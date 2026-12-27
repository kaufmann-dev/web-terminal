import { isDate } from './jsonl-dates.mjs';
import { isBlank } from './jsonl-document.mjs';

const CHOICE_MAX_VALUES = 12;
const CHOICE_MAX_LENGTH = 24;
const CHOICE_MIN_CELLS = 4;
const CHOICE_HUES = 6;
const MAX_DECIMALS = 6;
const MIN_WIDTH = 72;
const BASE_WIDTH = 320;
const MAX_WIDTH = 960;

const DECIMAL = /^-?\d+(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const PLAIN_DECIMAL = /^-?\d+(?:\.(\d+))?$/;

// The items of a JSON array of strings, or null for any other cell.
export function listItems(cell) {
  if (cell?.type !== 'json' || cell.source[0] !== '[') return null;
  const items = JSON.parse(cell.source);
  return items.every((item) => typeof item === 'string') ? items : null;
}

function isChoice(cells) {
  if (cells.length < CHOICE_MIN_CELLS) return false;
  const values = new Set();
  for (const { text } of cells) {
    if (text.length > CHOICE_MAX_LENGTH || /[\r\n]/.test(text)) return false;
    values.add(text);
    if (values.size > CHOICE_MAX_VALUES) return false;
  }
  return values.size >= 2 && values.size <= cells.length / 2 && ![...values].some(isDate);
}

// How a column is shown, edited, and filtered. The kind never changes what is stored.
export function columnKind(allCells) {
  const cells = allCells.filter((cell) => !isBlank(cell));
  if (!cells.length) return 'empty';
  const [{ type }] = cells;
  if (cells.some((cell) => cell.type !== type)) return 'mixed';
  if (type === 'number' || type === 'boolean') return type;
  if (type === 'json') return cells.every(listItems) ? 'list' : 'mixed';
  if (cells.every((cell) => isDate(cell.text))) return 'date';
  return isChoice(cells) ? 'choice' : 'text';
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'variant' });

// The distinct values of a column with the number of cells holding each.
export function valueCounts(cells) {
  const counts = new Map();
  for (const cell of cells) {
    if (!isBlank(cell)) counts.set(cell.text, (counts.get(cell.text) ?? 0) + 1);
  }
  return new Map([...counts].sort(([a], [b]) => collator.compare(a, b)));
}

export function choiceHue(value) {
  let hash = 0;
  for (const character of value) hash = (hash * 31 + character.codePointAt(0)) >>> 0;
  return hash % CHOICE_HUES;
}

// Values keep their hue when others are added, except where two of them would share one.
export function choiceHues(values) {
  const hues = new Map();
  const used = new Set();
  for (const value of [...values].sort()) {
    let hue = choiceHue(value);
    if (used.size < CHOICE_HUES) while (used.has(hue)) hue = (hue + 1) % CHOICE_HUES;
    used.add(hue);
    hues.set(value, hue);
  }
  return hues;
}

export function decimalPlaces(cells) {
  let places = 0;
  for (const cell of cells) {
    if (cell?.type === 'number') places = Math.max(places, PLAIN_DECIMAL.exec(cell.text)?.[1]?.length ?? 0);
  }
  return Math.min(places, MAX_DECIMALS);
}

// The invisible digits that align a number's decimal point with the rest of its column.
export function decimalPad(text, places) {
  const match = PLAIN_DECIMAL.exec(text);
  if (!match || !places) return '';
  const missing = Math.max(0, places - (match[1]?.length ?? 0));
  return (match[1] ? '' : '.') + '0'.repeat(missing);
}

// Small values keep their first digits, or they would round to zero.
const rounded = (value, places) => Number(Math.abs(value) < 0.01 ? value.toPrecision(6) : value.toFixed(places));

export function columnStats(allCells) {
  const cells = allCells.filter((cell) => cell?.type === 'number');
  const values = cells.map((cell) => Number(cell.text));
  if (!values.length || values.some((value) => !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  const exactPlaces = cells.reduce((places, { text }) => {
    const [, decimals = '', exponent = 0] = DECIMAL.exec(text);
    return Math.max(places, decimals.length - Number(exponent));
  }, 0);
  const places = Math.min(exactPlaces, MAX_DECIMALS);
  // A sum has no more places than its values. Others come from the way computers add.
  const total = Number(values.reduce((sum, value) => sum + value, 0).toFixed(Math.min(exactPlaces, 100)));
  return {
    count: values.length,
    sum: rounded(total, places),
    average: rounded(total / values.length, places + 2),
  };
}

// A list as comma-separated text, or null when that text could not be read back.
export function listText(cell) {
  const items = listItems(cell);
  if (!items || items.some((item) => !item || /[,\r\n]/.test(item) || item !== item.trim())) return null;
  return items.join(', ');
}

export function listSource(text) {
  return JSON.stringify(text.split(/[,\r\n]/).map((item) => item.trim()).filter(Boolean));
}

// Columns first get the width of their content up to a limit. Spare room goes to the columns whose
// content needs more, and what is left is for the trailing filler.
export function columnWidths({ columns, available }) {
  const base = columns.map(({ natural, resized }) => resized ?? Math.min(BASE_WIDTH, Math.max(MIN_WIDTH, natural)));
  const wanted = columns.map(({ natural, resized }, index) => (
    resized === undefined ? Math.max(0, Math.min(natural, MAX_WIDTH) - base[index]) : 0));
  const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);
  const spare = Math.max(0, available - sum(base));
  const share = Math.min(1, spare / (sum(wanted) || 1));
  return base.map((width, index) => width + Math.floor(wanted[index] * share));
}

export function fittedWidth(natural) {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, natural));
}
