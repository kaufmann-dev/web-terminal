'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const load = () => import('../public/js/jsonl-document.mjs');
const jsonl = (...rows) => `${rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n')}\n`;

test('parsing keeps column order, exact values, and unusable lines', async () => {
  const { parseDocument, serializeDocument, skippedSummary } = await load();
  const text = '{"name":"Revenue","2024":1.50,"2025":1789012345678901234}\r\n\r\n'
    + 'not json\n[1,2]\n{"__proto__":"a","constructor":{"x":[1,{"y":"},"}]},"name":"q\\"uo,te: \\u00e9"}\n"text"';
  const doc = parseDocument(text);
  assert.deepEqual(doc.columns, ['name', '2024', '2025', '__proto__', 'constructor']);
  assert.deepEqual(doc.rows.map((row) => row.id), [0, 4]);
  assert.deepEqual(doc.skipped, [3, 4, 6]);
  assert.equal(doc.rows[0].cells.get('2024').text, '1.50');
  assert.equal(doc.rows[0].cells.get('2025').text, '1789012345678901234');
  assert.equal(doc.rows[1].cells.get('__proto__').text, 'a');
  assert.equal(doc.rows[1].cells.get('constructor').source, '{"x":[1,{"y":"},"}]}');
  assert.equal(doc.rows[1].cells.get('name').text, 'q"uo,te: é');
  assert.equal(doc.rows[0].cells.get('constructor'), undefined);
  assert.equal(serializeDocument(doc), text);

  for (const unchanged of ['', '\n', '{}', '{}\n', ' \n{ "a" : 1 }\n\n']) {
    assert.equal(serializeDocument(parseDocument(unchanged)), unchanged, JSON.stringify(unchanged));
  }
  assert.deepEqual(parseDocument('').columns, []);

  assert.equal(skippedSummary([]), '');
  assert.equal(skippedSummary([4]), 'Line 4 is not a JSON object. It stays in the file but is not shown.');
  assert.match(skippedSummary([4, 9, 12]), /^Lines 4, 9, and 12 are not JSON objects\./);
  assert.match(skippedSummary([1, 2, 3, 4, 5, 6, 7]), /^Lines 1, 2, 3, 4, 5, and 2 more are not/);
});

test('editing a cell rewrites only its line and leaves the other values exact', async () => {
  const { parseDocument, serializeDocument, setCell } = await load();
  const text = '{"id":1789012345678901234, "price":1.50, "note":"x"}\r\nbroken\n{ "id": 2 }\n';
  const doc = parseDocument(text);
  const edited = setCell(doc, 0, 'note', 'two\nlines');
  assert.equal(serializeDocument(edited),
    '{"id":1789012345678901234,"price":1.50,"note":"two\\nlines"}\r\nbroken\n{ "id": 2 }\n');
  assert.equal(serializeDocument(doc), text);
  assert.equal(serializeDocument(setCell(doc, 0, 'note', 'x')), text);
  assert.equal(serializeDocument(setCell(doc, 2, 'note', '')), text);
  assert.equal(serializeDocument(setCell(doc, 2, 'note', 'new')).split('\n')[2], '{"id":2,"note":"new"}');
});

test('typed values keep the type of text cells and are read like spreadsheet cells otherwise', async () => {
  const { cellSource, columnIsText, parseDocument } = await load();
  const doc = parseDocument(jsonl({ phone: '0043', amount: 1, empty: null, mixed: 'a', meta: { a: 1 } },
    { phone: null, amount: null, empty: '', mixed: 2 }));
  const [first, second] = doc.rows.map((row) => row.cells);
  assert.equal(columnIsText(doc, 'phone'), true);
  assert.equal(columnIsText(doc, 'mixed'), false);
  assert.equal(columnIsText(doc, 'empty'), false);

  assert.equal(cellSource('12', { previous: first.get('phone'), textColumn: true }), '"12"');
  assert.equal(cellSource('12', { previous: second.get('phone'), textColumn: true }), '"12"');
  assert.equal(cellSource('12', { previous: undefined, textColumn: true }), '"12"');
  assert.equal(cellSource('', { previous: first.get('phone'), textColumn: true }), 'null');
  assert.equal(cellSource('12', { previous: first.get('empty') }), '12');
  for (const [typed, source] of [
    [' 1.50 ', '1.50'], ['-3e5', '-3e5'], ['9007199254740993', '9007199254740993'], ['007', '"007"'],
    ['1,5', '"1,5"'], ['true', 'true'], ['True', '"True"'], ['null', '"null"'], ['[1, 2]', '[1, 2]'],
    ['{"a":\n1}', '{"a": 1}'], ['{broken', '"{broken"'], [' padded ', '" padded "'], ['2026-12-01', '"2026-12-01"'],
  ]) {
    assert.equal(cellSource(typed, { previous: first.get('amount') }), source, typed);
  }
  assert.equal(cellSource('{"a":2}', { previous: first.get('meta') }), '{"a":2}');
  assert.throws(() => cellSource('{"a":', { previous: first.get('meta') }), /Enter valid JSON/);
  assert.throws(() => cellSource('2', { previous: first.get('meta') }), /Enter valid JSON/);
});

test('rows and columns are added, renamed, and deleted', async () => {
  const doc = await load();
  const { parseDocument, serializeDocument } = doc;
  const table = parseDocument('{"a":1,"b":"x"}\nbroken\n{"b":"y"}');

  const added = doc.addRow(table);
  assert.equal(serializeDocument(added), '{"a":1,"b":"x"}\nbroken\n{"b":"y"}\n{"a":null,"b":null}\n');
  assert.notEqual(added.lines.at(-1).id, table.lines.at(-1).id);
  assert.equal(serializeDocument(doc.addRow(parseDocument('{"a":1}\r\n'))), '{"a":1}\r\n{"a":null}\r\n');
  assert.equal(serializeDocument(doc.deleteRow(table, 0)), 'broken\n{"b":"y"}');
  assert.equal(serializeDocument(doc.deleteRow(parseDocument('{"a":1}\n'), 0)), '');
  const readded = doc.addRow(doc.deleteRow(added, 3));
  assert.equal(new Set(readded.lines.map((line) => line.id)).size, readded.lines.length);

  assert.equal(serializeDocument(doc.addColumn(table, 'c "d"')),
    '{"a":1,"b":"x","c \\"d\\"":null}\nbroken\n{"b":"y","c \\"d\\"":null}');
  assert.equal(serializeDocument(doc.addColumn(parseDocument(''), 'name')), '{"name":null}\n');
  const renamed = doc.renameColumn(table, 'a', 'amount');
  assert.equal(serializeDocument(renamed), '{"amount":1,"b":"x"}\nbroken\n{"b":"y"}');
  assert.deepEqual(renamed.columns, ['amount', 'b']);
  assert.equal(serializeDocument(doc.deleteColumn(table, 'b')), '{"a":1}\nbroken\n{}');

  // Rows and columns go beside a neighbor, and a row without the neighboring key follows the order.
  assert.equal(serializeDocument(doc.addRow(table, { before: 0 })), '{"a":null,"b":null}\n{"a":1,"b":"x"}\nbroken\n{"b":"y"}');
  assert.equal(serializeDocument(doc.addRow(table, { after: 0 })), '{"a":1,"b":"x"}\n{"a":null,"b":null}\nbroken\n{"b":"y"}');
  assert.equal(serializeDocument(doc.addRow(table, { after: 2 })), '{"a":1,"b":"x"}\nbroken\n{"b":"y"}\n{"a":null,"b":null}\n');
  assert.equal(serializeDocument(doc.addRow(parseDocument('{"a":1}\r\n{"a":2}\r\n'), { before: 1 })),
    '{"a":1}\r\n{"a":null}\r\n{"a":2}\r\n');
  const spaced = parseDocument('{ "a" : 1.50 }\n{"a":2}\n');
  const duplicated = doc.duplicateRow(spaced, 0);
  assert.equal(serializeDocument(duplicated), '{ "a" : 1.50 }\n{ "a" : 1.50 }\n{"a":2}\n');
  assert.equal(new Set(duplicated.lines.map((line) => line.id)).size, 3);
  const wide = parseDocument('{"a":1,"b":2,"2024":3}\n{"2024":4}\n{"b":5}\n');
  assert.equal(serializeDocument(doc.addColumn(wide, 'n', { before: 'b' })),
    '{"a":1,"n":null,"b":2,"2024":3}\n{"n":null,"2024":4}\n{"n":null,"b":5}\n');
  assert.equal(serializeDocument(doc.addColumn(wide, 'n', { after: 'b' })),
    '{"a":1,"b":2,"n":null,"2024":3}\n{"n":null,"2024":4}\n{"b":5,"n":null}\n');
  assert.deepEqual(doc.addColumn(wide, 'n', { after: '2024' }).columns, ['a', 'b', '2024', 'n']);

  assert.equal(serializeDocument(doc.setCellSource(spaced, 0, 'a', 'true')), '{"a":true}\n{"a":2}\n');
  assert.equal(doc.setCellSource(spaced, 0, 'a', '1.50'), spaced);
  assert.equal(doc.setCell(spaced, 0, 'a', '1.50'), spaced);

  assert.equal(doc.columnNameError(table, ''), 'Enter a column name.');
  assert.equal(doc.columnNameError(table, 'a'), 'A column with this name already exists.');
  assert.equal(doc.columnNameError(table, 'a', 'a'), '');
  assert.equal(doc.columnNameError(table, 'c'), '');
});

test('sorting compares by type and keeps blank cells last', async () => {
  const { parseDocument, selectRows } = await load();
  const doc = parseDocument(jsonl('{"v":10}', '{"v":null}', '{"v":"b10"}', '{"v":9}', '{}', '{"v":"B2"}', '{"v":true}',
    '{"v":""}', '{"v":[1]}', '{"v":9007199254740993}', '{"v":9007199254740992}', '{"v":9.0}'));
  const order = (direction) => selectRows(doc, { sort: { column: 'v', direction } }).map((row) => row.id);
  assert.deepEqual(order('ascending'), [3, 11, 0, 10, 9, 5, 2, 6, 8, 1, 4, 7]);
  assert.deepEqual(order('descending'), [8, 6, 2, 5, 9, 10, 0, 3, 11, 1, 4, 7]);
  assert.deepEqual(selectRows(doc).map((row) => row.id), doc.rows.map((row) => row.id));
});

test('search and column filters select rows', async () => {
  const { columnFilter, parseDocument, selectRows } = await load();
  const doc = parseDocument(jsonl(
    { name: 'Hosting', status: 'open', amount: 120, due: '2026-12-15' },
    { name: 'Insurance', status: 'Open', amount: 99.5, due: '2027-01-31' },
    { name: 'Rent', status: 'paid', amount: 'n/a', due: null },
    { name: 'Re-opened', status: '', amount: -5 },
  ));
  const ids = (filters, search) => selectRows(doc, { search, filters: new Map(Object.entries(filters)) }).map((row) => row.id);
  assert.deepEqual(ids({ status: ' OPEN ' }), [0, 1]);
  assert.deepEqual(ids({}, 'open'), [0, 1, 3]);
  assert.deepEqual(ids({ amount: '>=99.5' }), [0, 1]);
  assert.deepEqual(ids({ amount: '< 99.5' }), [3]);
  assert.deepEqual(ids({ amount: '<=99.50' }), [1, 3]);
  assert.deepEqual(ids({ amount: '>0' }), [0, 1]);
  assert.deepEqual(ids({ amount: '=120.0' }), [0]);
  assert.deepEqual(ids({ due: '<2027' }), [0]);
  assert.deepEqual(ids({ due: '>=2026-12-15' }), [0, 1]);
  assert.deepEqual(ids({ status: '=open' }), [0, 1]);
  assert.deepEqual(ids({ status: '!=open' }), [2, 3]);
  assert.deepEqual(ids({ due: '=' }), [2, 3]);
  assert.deepEqual(ids({ due: '!=' }), [0, 1]);
  assert.deepEqual(ids({ name: '>m' }), [2, 3]);
  assert.deepEqual(ids({ status: 'open', amount: '>100' }, 'host'), [0]);
  assert.deepEqual(ids({ missing: 'x' }), []);
  for (const incomplete of ['', '  ', '>', '<= ']) assert.equal(columnFilter(incomplete), null, incomplete);
});

test('a picked choice matches exactly', async () => {
  const { parseDocument, selectRows } = await load();
  const doc = parseDocument(jsonl({ c: 'New' }, { c: 'new' }, { c: ' new' }, { c: '1' }, { c: '1.0' }, { c: null }));
  const ids = (query) => selectRows(doc, { kinds: new Map([['c', 'choice']]), filters: new Map([['c', query]]) }).map((row) => row.id);
  assert.deepEqual(['=New', '=new', '= new', '=1', '=1.0', '=', ''].map(ids), [[0], [1], [2], [3], [4], [5], [0, 1, 2, 3, 4, 5]]);
});

test('date columns are searched as shown and sorted by time', async () => {
  const { parseDocument, selectRows } = await load();
  const doc = parseDocument(jsonl({ due: '2026-12-31' }, { due: '2027-03-31' }, { due: '2027-01-05' }, { due: null },
    { due: 'later' }));
  const kinds = new Map([['due', 'date']]);
  const ids = (query, search) => selectRows(doc, { kinds, search, filters: new Map([['due', query]]) }).map((row) => row.id);
  assert.deepEqual(ids('31.'), [0, 1]);
  assert.deepEqual(ids('5.1.2027'), [2]);
  assert.deepEqual(ids('2027-01-05'), [2]);
  assert.deepEqual(ids('2027'), [1, 2]);
  assert.deepEqual(ids('', '31.03.2027'), [1]);
  assert.deepEqual(ids('>=5.1.2027'), [1, 2]);
  assert.deepEqual(ids('>2026-12-31'), [1, 2]);
  assert.deepEqual(ids('<=01.2027'), [0, 2]);
  assert.deepEqual(ids('<2027'), [0]);
  assert.deepEqual(ids('=1.2027'), [2]);
  assert.deepEqual(ids('=31.12.2026'), [0]);
  assert.deepEqual(ids('!=31.12.2026'), [1, 2, 3, 4]);
  assert.deepEqual(ids('='), [3]);
  assert.deepEqual(ids('>31.1'), []);
  const sorted = (direction) => selectRows(doc, { kinds, sort: { column: 'due', direction } }).map((row) => row.id);
  assert.deepEqual(sorted('ascending'), [0, 2, 1, 4, 3]);
  assert.deepEqual(sorted('descending'), [4, 1, 2, 0, 3]);
});
