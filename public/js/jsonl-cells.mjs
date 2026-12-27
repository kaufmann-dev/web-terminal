import {
  choiceHue, choiceHues, columnKind, decimalPad, decimalPlaces, listItems, valueCounts,
} from './jsonl-columns.mjs';
import { shownText } from './jsonl-dates.mjs';
import { isBlank } from './jsonl-document.mjs';

const MAX_CELL_TEXT = 500;
const MAX_MEASURED_TEXT = 200;
// The weight of the first column, which is the widest
const TEXT_FONT = '500 14px Inter';
const CHIP_FONT = '500 12px Inter';
const HEADER_FONT = '600 12px Inter';
const MONO_FONT = '12px "JetBrains Mono"';
const CELL_SPACE = 26;
const CHIP_SPACE = 16;
const CHIP_GAP = 4;

export const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};

// What a column needs to know about its values to show them.
export function describeColumn(cells) {
  const kind = columnKind(cells);
  return {
    kind,
    places: kind === 'number' ? decimalPlaces(cells) : 0,
    hues: kind === 'choice' ? choiceHues(valueCounts(cells).keys()) : null,
  };
}

// Canvas text cannot use equal-width digits, so numbers and dates are measured in the document.
let probe;
function tabularWidth(text) {
  if (!probe) {
    probe = element('span', '', 'jsonl-probe');
    probe.setAttribute('aria-hidden', 'true');
    document.body.append(probe);
  }
  probe.textContent = text;
  return probe.offsetWidth;
}

let context;
function textWidth(text, font) {
  context ??= document.createElement('canvas').getContext('2d');
  context.font = font;
  return context.measureText(text.slice(0, MAX_MEASURED_TEXT)).width;
}

export function loadFonts() {
  return Promise.all([TEXT_FONT, CHIP_FONT, HEADER_FONT, MONO_FONT].map((font) => document.fonts.load(font)))
    .catch(() => { /* Widths are measured with the fallback font. */ });
}

// The width that shows a column's name and the longest of the given cells on one line.
export function naturalWidth(name, cells, { kind, places }, headerSpace) {
  let width = textWidth(name, HEADER_FONT) + headerSpace;
  if (kind === 'number' || kind === 'date') {
    const texts = cells.map((cell) => (cell ? shownText(cell, kind) + decimalPad(cell.text, places) : ''));
    const longest = texts.reduce((found, text) => (text.length > found.length ? text : found), '');
    return Math.ceil(Math.max(width, tabularWidth(longest) + CELL_SPACE));
  }
  for (const cell of cells) {
    if (isBlank(cell)) continue;
    let content = 0;
    if (kind === 'choice' && cell.type === 'string') content = textWidth(cell.text, CHIP_FONT) + CHIP_SPACE;
    else if (kind === 'list') {
      for (const item of listItems(cell) ?? [cell.text]) content += textWidth(item, CHIP_FONT) + CHIP_SPACE + CHIP_GAP;
    } else if (cell.type === 'json') content = textWidth(cell.text, MONO_FONT);
    else content = textWidth(cell.text.split('\n', 1)[0], TEXT_FONT);
    width = Math.max(width, content + CELL_SPACE);
  }
  return Math.ceil(width);
}

// Appends text with the search matches marked.
function appendText(node, text, search) {
  const shown = text.length > MAX_CELL_TEXT ? `${text.slice(0, MAX_CELL_TEXT)}…` : text;
  if (!search) {
    node.append(shown);
    return;
  }
  const lower = shown.toLowerCase();
  let start = 0;
  // Lowercasing can change the length of a few characters, so those cells stay unmarked.
  for (let index = lower.length === shown.length ? lower.indexOf(search) : -1; index !== -1;
    index = lower.indexOf(search, start)) {
    node.append(shown.slice(start, index), element('mark', shown.slice(index, index + search.length)));
    start = index + search.length;
  }
  node.append(shown.slice(start));
}

function chip(text, search, hue) {
  const node = element('span', '', 'tag');
  if (hue !== undefined) node.dataset.hue = hue;
  appendText(node, text, search);
  return node;
}

function checkbox(checked, label, onToggle) {
  const target = element('label', '', 'jsonl-check');
  const input = element('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.tabIndex = -1;
  input.setAttribute('aria-label', label);
  input.addEventListener('change', onToggle);
  target.append(input);
  return target;
}

export function fillCell(node, cell, { kind, places, hues }, { label, search, onToggle }) {
  const value = element('div', '', 'jsonl-value');
  const type = cell?.type ?? 'null';
  node.classList.remove('is-editing');
  node.dataset.kind = kind;
  node.dataset.type = type;
  node.removeAttribute('title');
  if (kind === 'boolean' && type === 'boolean') {
    value.append(checkbox(cell.text === 'true', label, onToggle));
  } else if (kind === 'boolean' && isBlank(cell)) {
    const dash = element('span', '–', 'jsonl-dash');
    dash.setAttribute('aria-hidden', 'true');
    value.append(dash);
  } else if (kind === 'choice' && type === 'string' && cell.text) {
    value.append(chip(cell.text, search, hues.get(cell.text) ?? choiceHue(cell.text)));
  } else if (kind === 'list' && listItems(cell)) {
    value.append(...listItems(cell).map((item) => chip(item, search)));
  } else if (!isBlank(cell)) {
    appendText(value, shownText(cell, kind), search);
    if (type === 'number') {
      const pad = decimalPad(cell.text, places);
      if (pad) {
        const space = element('span', '', 'jsonl-pad');
        space.dataset.pad = pad;
        value.append(space);
      }
    }
  }
  node.replaceChildren(value);
}
