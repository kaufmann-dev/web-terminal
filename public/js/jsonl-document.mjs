import { datePrefix, isDate, shownText } from './jsonl-dates.mjs';

// Every cell keeps the JSON text it was read from. Editing one cell therefore leaves the others
// in its row exactly as written, including integers and decimals JavaScript cannot represent.

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function makeCell(source) {
  switch (source[0]) {
    case '"': return { source, type: 'string', text: JSON.parse(source) };
    case '{':
    case '[': return { source, type: 'json', text: source };
    case 'n': return { source, type: 'null', text: '' };
    case 't':
    case 'f': return { source, type: 'boolean', text: source };
    default: return { source, type: 'number', text: source };
  }
}

const NULL_CELL = makeCell('null');

export function isBlank(cell) {
  return !cell || cell.text === '';
}

// Finds the members of an object that JSON.parse has already accepted. Object.keys would move
// keys such as "2024" to the front.
function objectCells(source) {
  const cells = new Map();
  let depth = 0;
  let key = null;
  let start = 0;
  const finishMember = (end) => {
    if (key !== null) cells.set(key, makeCell(source.slice(start, end).trim()));
    key = null;
  };
  for (const { 0: token, index } of source.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]/g)) {
    if (token === '{' || token === '[') {
      depth += 1;
    } else if (token === '}' || token === ']') {
      depth -= 1;
      if (depth === 0) finishMember(index);
    } else if (depth === 1) {
      if (token === ',') finishMember(index);
      else if (token === ':') start = index + 1;
      else if (key === null) key = JSON.parse(token);
    }
  }
  return cells;
}

function parseCells(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? objectCells(raw) : null;
  } catch {
    return null;
  }
}

function createDocument(lines, trailingNewline, nextId) {
  const columns = new Set();
  const rows = [];
  const skipped = [];
  lines.forEach((line, index) => {
    if (line.cells) {
      rows.push(line);
      for (const key of line.cells.keys()) columns.add(key);
    } else if (line.raw.trim()) {
      skipped.push(index + 1);
    }
  });
  return { lines, rows, columns: [...columns], skipped, trailingNewline, nextId };
}

export function parseDocument(text) {
  const raws = text.split('\n');
  const trailingNewline = raws.at(-1) === '';
  if (trailingNewline) raws.pop();
  return createDocument(raws.map((raw, id) => ({ id, raw, cells: parseCells(raw) })), trailingNewline, raws.length);
}

export function serializeDocument({ lines, trailingNewline }) {
  return lines.map((line) => line.raw).join('\n') + (trailingNewline && lines.length ? '\n' : '');
}

function makeLine(id, cells, lineEnd) {
  const members = [...cells].map(([key, cell]) => `${JSON.stringify(key)}:${cell.source}`);
  return { id, cells, raw: `{${members.join(',')}}${lineEnd}` };
}

const lineEnd = (line) => (line?.raw.endsWith('\r') ? '\r' : '');

// `change` returns the new cells of a row, or the same Map to leave its line untouched.
function changeRows(doc, change) {
  const lines = doc.lines.map((line) => {
    const cells = line.cells && change(line.cells, line);
    return cells === line.cells ? line : makeLine(line.id, cells, lineEnd(line));
  });
  return createDocument(lines, doc.trailingNewline, doc.nextId);
}

function insertRow(doc, columns, position = doc.lines.length) {
  const cells = new Map(columns.map((column) => [column, NULL_CELL]));
  const line = makeLine(doc.nextId, cells, lineEnd(doc.lines[position - 1] ?? doc.lines[position]));
  return createDocument(doc.lines.toSpliced(position, 0, line),
    doc.trailingNewline || position === doc.lines.length, doc.nextId + 1);
}

export function columnIsText(doc, column) {
  const cells = doc.rows.map((row) => row.cells.get(column)).filter((cell) => !isBlank(cell));
  return cells.length > 0 && cells.every((cell) => cell.type === 'string');
}

function isJsonContainer(text) {
  try {
    return /^[{[]/.test(text) && typeof JSON.parse(text) === 'object';
  } catch {
    return false;
  }
}

// The JSON text for a typed value. Strings stay strings; everything else is read like a spreadsheet
// cell.
export function cellSource(text, { previous, textColumn = false } = {}) {
  if (text === '') return 'null';
  const trimmed = text.trim();
  // A JSON text can span lines only as whitespace, and every row must stay on one line.
  const container = isJsonContainer(trimmed) ? trimmed.replace(/[\r\n]+/g, ' ') : null;
  if (previous?.type === 'json') {
    if (!container) throw new Error('Enter valid JSON.');
    return container;
  }
  if (previous?.type === 'string' || (isBlank(previous) && textColumn)) return JSON.stringify(text);
  if (NUMBER.test(trimmed) || trimmed === 'true' || trimmed === 'false') return trimmed;
  return container ?? JSON.stringify(text);
}

export function setCellSource(doc, id, column, source) {
  if (doc.lines.find((line) => line.id === id).cells.get(column)?.source === source) return doc;
  return changeRows(doc, (cells, line) => (line.id === id ? new Map(cells).set(column, makeCell(source)) : cells));
}

export function setCell(doc, id, column, text) {
  const previous = doc.lines.find((line) => line.id === id).cells.get(column);
  if (text === (previous?.text ?? '')) return doc;
  return setCellSource(doc, id, column, cellSource(text, { previous, textColumn: columnIsText(doc, column) }));
}

const lineAt = (doc, id) => doc.lines.findIndex((line) => line.id === id);

// Adds an empty row before or after another one, or at the end.
export function addRow(doc, { before, after } = {}) {
  const position = before !== undefined ? lineAt(doc, before)
    : after !== undefined ? lineAt(doc, after) + 1 : doc.lines.length;
  return insertRow(doc, doc.columns, position);
}

export function duplicateRow(doc, id) {
  const position = lineAt(doc, id);
  const copy = { ...doc.lines[position], id: doc.nextId };
  return createDocument(doc.lines.toSpliced(position + 1, 0, copy), doc.trailingNewline, doc.nextId + 1);
}

export function deleteRow(doc, id) {
  return createDocument(doc.lines.filter((line) => line.id !== id), doc.trailingNewline, doc.nextId);
}

export function columnNameError(doc, name, current = null) {
  if (!name) return 'Enter a column name.';
  return name !== current && doc.columns.includes(name) ? 'A column with this name already exists.' : '';
}

// Adds a column before or after another one, or at the end. A row without the neighboring key gets
// the new one where the column order puts it.
export function addColumn(doc, name, { before, after } = {}) {
  if (!doc.rows.length) return insertRow(doc, [name]);
  const rank = new Map(doc.columns.map((column, index) => [column, index]));
  const position = before !== undefined ? rank.get(before)
    : after !== undefined ? rank.get(after) + 1 : doc.columns.length;
  return changeRows(doc, (cells) => {
    const entries = [...cells];
    const index = entries.findIndex(([key]) => rank.get(key) >= position);
    return new Map(entries.toSpliced(index === -1 ? entries.length : index, 0, [name, NULL_CELL]));
  });
}

export function renameColumn(doc, from, to) {
  return changeRows(doc, (cells) => (cells.has(from)
    ? new Map([...cells].map(([key, cell]) => [key === from ? to : key, cell])) : cells));
}

export function deleteColumn(doc, name) {
  return changeRows(doc, (cells) => {
    if (!cells.has(name)) return cells;
    const remaining = new Map(cells);
    remaining.delete(name);
    return remaining;
  });
}

const TYPE_ORDER = { number: 0, string: 1, boolean: 2, json: 3 };
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function compareNumbers(a, b) {
  const result = order(Number(a), Number(b));
  return result === 0 && /^-?\d+$/.test(a) && /^-?\d+$/.test(b) ? order(BigInt(a), BigInt(b)) : result;
}

function compareCells(a, b) {
  if (a.type !== b.type) return TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
  return a.type === 'number' ? compareNumbers(a.text, b.text) : collator.compare(a.text, b.text);
}

function sortRows(rows, { column, direction }) {
  const sign = direction === 'descending' ? -1 : 1;
  return rows.toSorted((left, right) => {
    const a = left.cells.get(column);
    const b = right.cells.get(column);
    // Blank cells stay last in both directions.
    if (isBlank(a) || isBlank(b)) return Number(isBlank(a)) - Number(isBlank(b));
    return sign * compareCells(a, b);
  });
}

// Returns a test for one column's cells, or null when the query filters nothing.
export function columnFilter(query, kind) {
  // A choice is picked from the list, where "New" and "new" are two entries.
  if (kind === 'choice' && query.startsWith('=') && query !== '=') return (cell) => cell?.text === query.slice(1);
  const [, operator, operand] = /^(!=|>=|<=|=|>|<)?\s*(.*)$/s.exec(query.trim());
  const value = operand.toLowerCase();
  // A date column is compared by the day, month, or year that the query gives.
  const date = kind === 'date' ? datePrefix(value) : null;
  const shown = (cell) => shownText(cell, kind).toLowerCase();
  if (!operator) {
    return value ? (cell) => Boolean(cell) && (shown(cell).includes(value) || cell.text === date) : null;
  }
  const number = NUMBER.test(value);
  const compareDate = (cell) => order(cell.text.slice(0, date.length), date);
  const equals = (cell) => {
    if (!value) return isBlank(cell);
    if (isBlank(cell)) return false;
    if (date && isDate(cell.text)) return compareDate(cell) === 0;
    return number && NUMBER.test(cell.text) ? compareNumbers(cell.text, value) === 0 : shown(cell) === value;
  };
  if (operator === '=') return equals;
  if (operator === '!=') return (cell) => !equals(cell);
  if (!value) return null;
  const matches = {
    '>': (result) => result > 0, '>=': (result) => result >= 0,
    '<': (result) => result < 0, '<=': (result) => result <= 0,
  }[operator];
  return (cell) => {
    if (isBlank(cell)) return false;
    if (kind === 'date' && isDate(cell.text)) return date !== null && matches(compareDate(cell));
    if (number && NUMBER.test(cell.text)) return matches(compareNumbers(cell.text, value));
    // Compares text, but never a number with a word.
    return /^\d/.test(cell.text) === /^\d/.test(value) && matches(collator.compare(cell.text, value));
  };
}

// `kinds` holds the kind of each column, which decides how its cells read.
export function selectRows(doc, { search = '', filters = new Map(), sort = null, kinds = new Map() } = {}) {
  const needle = search.trim().toLowerCase();
  const tests = [...filters].map(([column, query]) => [column, columnFilter(query, kinds.get(column))])
    .filter(([, test]) => test);
  const rows = doc.rows.filter(({ cells }) => tests.every(([column, test]) => test(cells.get(column)))
    && (!needle || [...cells].some(([column, cell]) => shownText(cell, kinds.get(column)).toLowerCase().includes(needle))));
  return sort ? sortRows(rows, sort) : rows;
}

export function skippedSummary(skipped) {
  if (!skipped.length) return '';
  const shown = skipped.slice(0, 5);
  const rest = skipped.length - shown.length;
  const numbers = new Intl.ListFormat('en').format([...shown.map(String), ...(rest ? [`${rest} more`] : [])]);
  return skipped.length === 1
    ? `Line ${numbers} is not a JSON object. It stays in the file but is not shown.`
    : `Lines ${numbers} are not JSON objects. They stay in the file but are not shown.`;
}
