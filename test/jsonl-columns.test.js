'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const load = async () => ({
  ...(await import('../public/js/jsonl-columns.mjs')),
  ...(await import('../public/js/jsonl-dates.mjs')),
  ...(await import('../public/js/jsonl-document.mjs')),
});

async function cellsOf(...values) {
  const { parseDocument } = await load();
  const doc = parseDocument(values.map((value) => `{"v":${typeof value === 'string' ? value : JSON.stringify(value)}}`).join('\n'));
  return doc.rows.map((row) => row.cells.get('v'));
}
const text = (value) => JSON.stringify(value);

test('column kinds follow their values', async () => {
  const { columnKind } = await load();
  const kind = async (...values) => columnKind(await cellsOf(...values));
  assert.equal(await kind(null, '""'), 'empty');
  assert.equal(columnKind([undefined]), 'empty');
  assert.equal(await kind(1, null, 2.5), 'number');
  assert.equal(await kind(true, null, false), 'boolean');
  assert.equal(await kind('"2026-12-01"', null, '"2028-02-29"'), 'date');
  assert.equal(await kind(['a'], [], null), 'list');
  assert.equal(await kind('"open"', '"paid"', '"open"', '"paid"', null), 'choice');

  assert.equal(await kind('"2026-12-01"', '"2026-02-30"'), 'text');
  assert.equal(await kind('"2026-12-01"', '"2026-12-01T10:00:00Z"'), 'text');
  assert.equal(await kind(...Array(6).fill('"2026-12-01"'), ...Array(6).fill('"later"')), 'text');
  assert.equal(await kind(1, '"1"'), 'mixed');
  assert.equal(await kind(true, 1), 'mixed');
  assert.equal(await kind(['a'], [1]), 'mixed');
  assert.equal(await kind({ a: 1 }), 'mixed');
  // Too few values, one value, unique values, long values, and several lines are not choices.
  assert.equal(await kind('"a"', '"b"', '"a"'), 'text');
  assert.equal(await kind('"a"', '"a"', '"a"', '"a"'), 'text');
  assert.equal(await kind('"a"', '"b"', '"c"', '"d"', '"a"'), 'text');
  assert.equal(await kind(...Array(8).fill(text('x'.repeat(25))), ...Array(8).fill('"a"')), 'text');
  assert.equal(await kind(...Array(4).fill('"a\\nb"'), ...Array(4).fill('"c"')), 'text');
  const values = Array.from({ length: 13 }, (_, index) => text(`v${index}`));
  assert.equal(await kind(...values, ...values, ...values), 'text');
  assert.equal(await kind(...values.slice(1), ...values.slice(1)), 'choice');
});

test('dates are entered day first and stored year first', async () => {
  const { columnKind, dateText, enteredDate, parseDate, shownText } = await load();
  assert.equal(dateText('2026-12-31'), '31.12.2026');
  for (const entered of ['31.3.2027', '31.03.27', ' 31. 03. 2027 ', '31/3/2027', '31-03-2027', '31,3,2027', '31032027', '2027-03-31']) {
    assert.equal(parseDate(entered), '2027-03-31', entered);
  }
  for (const entered of ['', '31.3.', '03/31/2027', '30.2.2027', '0.1.2027', '31.3.202', '310327', '2027-02-30', 'soon']) {
    assert.equal(parseDate(entered), null, entered);
  }
  assert.equal(enteredDate('1.2.27', 'date'), '2027-02-01');
  assert.equal(enteredDate('1.2.2027', 'empty'), '2027-02-01');
  for (const entered of ['1.2.27', '01022027', '1-2-2027', '30.2.2027']) assert.equal(enteredDate(entered, 'empty'), null, entered);
  assert.equal(enteredDate('1.2.2027', 'text'), null);
  const [date, other] = await cellsOf('"2026-12-31"', '"later"');
  assert.equal(shownText(date, columnKind([date])), '31.12.2026');
  assert.equal(shownText(date, 'text'), '2026-12-31');
  assert.equal(shownText(other, 'date'), 'later');
  assert.equal(shownText(undefined, 'date'), '');
});

test('column widths follow content, fill spare room, and keep user widths', async () => {
  const { columnWidths, fittedWidth } = await load();
  assert.deepEqual(columnWidths({ columns: [{ natural: 40 }, { natural: 100 }], available: 1000 }), [72, 100]);
  // Only columns whose content needs more than the base width grow.
  assert.deepEqual(columnWidths({ columns: [{ natural: 100 }, { natural: 620 }], available: 1000 }), [100, 620]);
  assert.deepEqual(columnWidths({ columns: [{ natural: 520 }, { natural: 420 }], available: 790 }), [420, 370]);
  assert.deepEqual(columnWidths({ columns: [{ natural: 5000 }], available: 3000 }), [960]);
  assert.deepEqual(columnWidths({ columns: [{ natural: 900 }, { natural: 900 }], available: 300 }), [320, 320]);
  assert.deepEqual(columnWidths({ columns: [{ natural: 900, resized: 50 }, { natural: 400 }], available: 600 }),
    [50, 400]);
  assert.deepEqual(columnWidths({ columns: [], available: 100 }), []);
  assert.deepEqual([10, 500, 5000].map(fittedWidth), [72, 500, 960]);
});

test('choice values are counted and keep distinct, stable hues', async () => {
  const { choiceHue, choiceHues, valueCounts } = await load();
  const counts = valueCounts(await cellsOf('"open"', '"paid"', null, '"open"', '""', '"late"'));
  assert.deepEqual([...counts], [['late', 1], ['open', 2], ['paid', 1]]);
  const hues = choiceHues(['paid', 'open', 'late']);
  assert.equal(new Set(hues.values()).size, 3);
  assert.deepEqual(hues, choiceHues(['late', 'paid', 'open']));
  // A value whose own hue is free does not move when another value with a different hue is added.
  const free = [...'abcdefghij'].find((value) => ![...hues.values()].includes(choiceHue(value)));
  const extended = choiceHues(['paid', 'open', 'late', `${free}`]);
  for (const [value, hue] of hues) assert.equal(extended.get(value), hue, value);
  for (const hue of choiceHues([...'abcdefghijkl']).values()) assert.ok(hue >= 0 && hue < 6);
});

test('decimals align and numbers are summarized', async () => {
  const { columnStats, decimalPad, decimalPlaces } = await load();
  assert.equal(decimalPlaces(await cellsOf('1.5', '20', '3.125', '1e3', null)), 3);
  assert.equal(decimalPlaces(await cellsOf('0.123456789')), 6);
  assert.equal(decimalPad('940', 2), '.00');
  assert.equal(decimalPad('-1.5', 2), '0');
  assert.equal(decimalPad('1.25', 2), '');
  assert.equal(decimalPad('940', 0), '');
  assert.equal(decimalPad('1e3', 2), '');
  assert.deepEqual(columnStats(await cellsOf('0.1', '0.2', null, '"text"')), { count: 2, sum: 0.3, average: 0.15 });
  assert.deepEqual(columnStats(await cellsOf('1', '1', '2')), { count: 3, sum: 4, average: 1.33 });
  assert.deepEqual(columnStats(await cellsOf('1e-05', '2e-05')), { count: 2, sum: 0.00003, average: 0.000015 });
  assert.deepEqual(columnStats(await cellsOf('0.00000012', '0.5')), { count: 2, sum: 0.5, average: 0.25000006 });
  assert.deepEqual(columnStats(await cellsOf('0.1', '0.2', '-0.3')), { count: 3, sum: 0, average: 0 });
  assert.deepEqual(columnStats(await cellsOf('12.5', '1e2')), { count: 2, sum: 112.5, average: 56.25 });
  assert.equal(columnStats(await cellsOf(null)), null);
  assert.equal(columnStats(await cellsOf('1', '1789012345678901234')), null);
  assert.equal(columnStats(await cellsOf('1', '1e999')), null);
});

test('lists are edited as comma-separated text when it reads back unchanged', async () => {
  const { listItems, listSource, listText } = await load();
  const [plain, empty, comma, padded, blank, numbers, object, string] = await cellsOf(
    ['a', 'b c'], [], ['a,b'], [' a'], [''], [1], { a: 1 }, '"[]"');
  assert.deepEqual(listItems(plain), ['a', 'b c']);
  assert.equal(listText(plain), 'a, b c');
  assert.equal(listSource(listText(plain)), plain.source);
  assert.equal(listText(empty), '');
  for (const cell of [comma, padded, blank, numbers, object, string, undefined]) assert.equal(listText(cell), null);
  for (const cell of [numbers, object, string, undefined]) assert.equal(listItems(cell), null);
  assert.equal(listSource(' a ,, b\nc '), '["a","b","c"]');
  assert.equal(listSource(''), '[]');
});
