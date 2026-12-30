import {
  addColumn, addRow, columnNameError, deleteColumn, deleteRow, duplicateRow, isBlank, parseDocument,
  renameColumn, selectRows, serializeDocument, setCell, setCellSource, skippedSummary,
} from './jsonl-document.mjs';
import { columnStats, columnWidths, fittedWidth, listSource, valueCounts } from './jsonl-columns.mjs';
import { enteredDate, shownText } from './jsonl-dates.mjs';
import { describeColumn, element, fillCell, loadFonts, naturalWidth } from './jsonl-cells.mjs';
import { openEditor } from './jsonl-editor.mjs';
import { createMenu } from './jsonl-menu.mjs';
import { bindSearchShortcut, CHECK_INTERVAL_MS, closeOnOutsideClick } from './dialogs.mjs';
import { icon } from './icons.mjs';
import { bindTheme } from './theme.mjs';

const PAGE_ROWS = 500;
const MAX_COLUMNS = 200;
const MAX_UNDO = 100;
const MAX_MEASURED_CELLS = 20_000;
const MAX_TITLE = 2000;
const MIN_RESIZED_WIDTH = 48;
const FILLER_WIDTH = 40;
const SIGN_IN_AGAIN = 'Your login session has expired. Sign in again in another tab, then retry.';

const get = (id) => document.getElementById(`jsonl-${id}`);
const root = document.getElementById('jsonl');
const { contentUrl } = root.dataset;
const maxBytes = Number(root.dataset.maxBytes);
const grid = get('grid');
const [columnGroup] = grid.getElementsByTagName('colgroup');
const head = grid.tHead;
const body = grid.tBodies[0];
const scroll = get('scroll');
const search = get('search');
const addRowButton = get('add-row');
const dialog = get('column-dialog');
const columnName = get('column-name');
const menu = createMenu(get('menu'));

// The document is immutable; the view lists the ids of the rows that pass the filters, in sort
// order. Edits leave the view alone so that a row does not jump while it is being edited.
let doc = null;
let lineIndex = new Map();
let view = [];
let limit = PAGE_ROWS;
let sort = null;
let filters = new Map();
let selected = null;
let editor = null;
let undoStack = [];
let redoStack = [];
// How each column is shown. It is kept while editing so that a column does not change its look.
let layouts = new Map();
let widths = new Map();
let changeNote = '';

let version = '';
let revision = 0;
let savedRevision = 0;
let saving = false;
let conflict = false;
let csrfToken = '';
let loadSequence = 0;

const columns = () => doc.columns.slice(0, MAX_COLUMNS);
const visibleRows = () => view.slice(0, limit);
const lineOf = (id) => doc.lines[lineIndex.get(id)];
const cellOf = (id, column) => lineOf(id)?.cells.get(column);
const shownCell = (id, column) => shownText(cellOf(id, column), layouts.get(column).kind);
const columnCells = (column) => doc.rows.map((row) => row.cells.get(column));
const isDirty = () => revision !== savedRevision;
const isFiltered = () => Boolean(search.value.trim()) || [...filters.values()].some((query) => query.trim());
const plural = (count, noun) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

// Preferences are a convenience of this browser; the page works without them.
function readPreference(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(`jsonl-${key}`)) ?? fallback;
  } catch {
    return fallback;
  }
}

function writePreference(key, value) {
  try { localStorage.setItem(`jsonl-${key}`, JSON.stringify(value)); } catch { /* Not kept. */ }
}

const widthsKey = `widths:${contentUrl}`;
const saveWidths = () => writePreference(widthsKey, Object.fromEntries(widths));
// The file viewer frames the page to show the table. Editing needs a tab of its own, because closing the
// viewer could lose a change.
const readOnly = window !== window.top;
const isLocked = () => conflict || readOnly;
// Not a media query: in a frame that is not laid out yet it can match at any width. Reading the width lays it out.
const phone = window.innerWidth <= 720;
// Padding, sort arrow, and menu button around a column name.
const HEADER_SPACE = phone ? 82 : 68;
// Without line numbers the first column reaches the edge, and its text starts below the viewer's search field.
const FIRST_COLUMN_INDENT = readOnly ? (phone ? 4 : 12) : 0;
// The viewer is for a quick look, so there the filters are open only after a click.
const FILTERS_KEY = readOnly ? 'viewer-filters' : 'filters';
let showFilters = readPreference(FILTERS_KEY, !phone && !readOnly);
let wrapText = readPreference('wrap', false);

function setStatus(text) {
  get('status').textContent = text;
}

let alertAction = () => {};
function setAlert(text = '', label = '', action = () => {}) {
  get('alert-text').textContent = text;
  get('alert-action').textContent = label;
  get('alert').hidden = !text;
  alertAction = action;
}

function setDocument(next) {
  doc = next;
  lineIndex = new Map(doc.lines.map((line, index) => [line.id, index]));
}

function iconButton(name, label, action, className) {
  const button = element('button', '', className);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.append(icon(name));
  button.addEventListener('click', action);
  return button;
}

// Columns

function measureColumn(column, layout) {
  const measured = Math.max(50, Math.min(PAGE_ROWS, Math.floor(MAX_MEASURED_CELLS / columns().length)));
  return naturalWidth(column, columnCells(column).slice(0, measured), layout, HEADER_SPACE);
}

function describe(column) {
  const layout = describeColumn(columnCells(column));
  layouts.set(column, { ...layout, natural: measureColumn(column, layout) });
}

// Describes new columns and forgets removed ones.
function syncLayouts() {
  const names = columns();
  for (const column of layouts.keys()) if (!names.includes(column)) layouts.delete(column);
  for (const column of names) if (!layouts.has(column)) describe(column);
}

function layoutColumns() {
  if (!doc) return;
  const gutter = readOnly ? 0 : Math.max(48, String(doc.lines.length).length * 8 + 28);
  const names = columns();
  const dataWidths = columnWidths({
    columns: names.map((column) => ({ natural: layouts.get(column).natural, resized: widths.get(column) })),
    available: scroll.clientWidth - gutter - FIRST_COLUMN_INDENT - FILLER_WIDTH,
  });
  if (dataWidths.length) dataWidths[0] += FIRST_COLUMN_INDENT;
  const fixed = [gutter, ...dataWidths];
  const total = fixed.reduce((sum, width) => sum + width, FILLER_WIDTH);
  while (columnGroup.children.length > fixed.length + 1) columnGroup.lastChild.remove();
  while (columnGroup.children.length < fixed.length + 1) columnGroup.append(element('col'));
  fixed.forEach((width, index) => { columnGroup.children[index].style.width = `${width}px`; });
  // The trailing filler has no width of its own, so a table that fits is exactly as wide as the view.
  // Setting that width from clientWidth, which is rounded, would leave a fraction of a pixel to scroll.
  columnGroup.lastChild.style.width = '';
  const wide = total > scroll.clientWidth;
  grid.style.minWidth = wide ? `${total}px` : '';
  grid.style.setProperty('--jsonl-gutter', `${gutter}px`);
  grid.classList.toggle('is-wide', wide);
  // Cells scrolled into view stay clear of the sticky header.
  scroll.style.scrollPaddingTop = `${head.offsetHeight}px`;
}

function setWidth(column, width) {
  widths.set(column, Math.round(width));
  layoutColumns();
}

function fitColumn(column) {
  setWidth(column, fittedWidth(measureColumn(column, layouts.get(column))));
  saveWidths();
}

function resizeHandle(column, header) {
  const handle = element('span', '', 'jsonl-resize');
  handle.title = 'Drag to resize, double-click to fit';
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = header.offsetWidth - (column === columns()[0] ? FIRST_COLUMN_INDENT : 0);
    handle.setPointerCapture(event.pointerId);
    const move = (moved) => setWidth(column, Math.max(MIN_RESIZED_WIDTH, startWidth + moved.clientX - startX));
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', () => {
      handle.removeEventListener('pointermove', move);
      saveWidths();
    }, { once: true });
  });
  handle.addEventListener('dblclick', () => fitColumn(column));
  return handle;
}

// Rendering

function cellElement(id, column) {
  const index = columns().indexOf(column);
  return index === -1 ? null : body.querySelector(`tr[data-id="${id}"]`)?.cells[index + 1] ?? null;
}

function selectedElement() {
  return selected && cellElement(selected.id, selected.column);
}

function renderCell(node, id, column) {
  fillCell(node, cellOf(id, column), layouts.get(column), {
    label: `${column}, line ${lineIndex.get(id) + 1}`,
    search: search.value.trim().toLowerCase(),
    onToggle: () => {
      select(id, column, { focus: true });
      toggleSelected();
    },
  });
}

function rowElement(id) {
  const line = lineIndex.get(id) + 1;
  const row = element('tr');
  row.dataset.id = id;
  const number = element('th');
  number.scope = 'row';
  number.append(readOnly ? element('span', `Line ${line}`, 'sr-only') : rowMenuButton(id, line));
  row.append(number);
  for (const column of columns()) {
    const node = element('td');
    node.tabIndex = -1;
    renderCell(node, id, column);
    row.append(node);
  }
  row.append(element('td', '', 'jsonl-filler'));
  return row;
}

function rowMenuButton(id, line) {
  const button = element('button', '', 'jsonl-row-menu');
  button.type = 'button';
  button.tabIndex = -1;
  button.setAttribute('aria-label', `Line ${line}, row actions`);
  button.setAttribute('aria-haspopup', 'menu');
  button.append(element('span', String(line)), icon('ellipsis-vertical'));
  button.addEventListener('click', () => {
    select(id, selected?.column ?? columns()[0]);
    openRowMenu(id, button.getBoundingClientRect(), button);
  });
  return button;
}

// The closed field shows the chosen option, so that one goes without its number of rows, which may not fit.
function labelFilterOptions(control) {
  for (const option of control.options) {
    const { name, count } = option.dataset;
    option.text = count === undefined || option.selected ? name : `${name} (${count})`;
  }
}

function fillFilterOptions(control, column) {
  const query = filters.get(column) ?? '';
  const cells = columnCells(column);
  const counts = valueCounts(cells);
  const blanks = cells.filter(isBlank).length;
  const options = [];
  const add = (name, value, count) => {
    const option = new Option(name, value);
    option.dataset.name = name;
    if (count !== undefined) option.dataset.count = count.toLocaleString();
    options.push(option);
  };
  add('All', '');
  for (const [value, count] of counts) add(value, `=${value}`, count);
  if (blanks || query === '=') add('Empty', '=', blanks);
  if (query && !options.some((option) => option.value === query)) add(query.replace(/^=/, ''), query);
  control.replaceChildren(...options);
  control.value = query;
  labelFilterOptions(control);
}

function filterControl(column) {
  const { kind } = layouts.get(column);
  const picks = kind === 'choice' || kind === 'boolean';
  const control = element(picks ? 'select' : 'input');
  if (picks) {
    fillFilterOptions(control, column);
    control.addEventListener('focus', () => fillFilterOptions(control, column));
  } else {
    control.type = 'search';
    control.autocomplete = 'off';
    control.autocapitalize = 'none';
    control.spellcheck = false;
    control.title = 'Contains text, or use = != > >= < <=';
    control.value = filters.get(column) ?? '';
  }
  control.setAttribute('aria-label', `Filter ${column}`);
  const mark = () => control.classList.toggle('is-active', Boolean(control.value.trim()));
  control.addEventListener('input', () => {
    filters.set(column, control.value);
    if (picks) labelFilterOptions(control);
    mark();
    updateView();
  });
  mark();
  return control;
}

function renderHead() {
  const names = element('tr');
  const queries = element('tr', '', 'jsonl-filters');
  const corner = element('th');
  corner.scope = 'col';
  corner.append(element('span', 'Line', 'sr-only'));
  names.append(corner);
  queries.append(element('td'));
  for (const column of columns()) {
    const header = element('th');
    header.scope = 'col';
    header.dataset.kind = layouts.get(column).kind;
    const content = element('div', '', 'jsonl-head');
    const button = element('button', '', 'jsonl-sort');
    button.type = 'button';
    button.title = column;
    button.append(element('span', column), element('span', '', 'jsonl-arrow'));
    button.addEventListener('click', () => cycleSort(column));
    const more = iconButton('ellipsis-vertical', `${column}, column actions`, () => openColumnMenu(column, more), 'jsonl-column-menu');
    more.setAttribute('aria-haspopup', 'menu');
    content.append(button, more);
    header.append(content, resizeHandle(column, header));
    names.append(header);
    const filter = element('td');
    filter.dataset.kind = header.dataset.kind;
    filter.append(filterControl(column), icon('funnel'));
    queries.append(filter);
  }
  const add = element('th', '', 'jsonl-filler');
  if (!readOnly) {
    const addButton = iconButton('plus', 'Add column', () => openColumnDialog({ mode: 'add' }), 'jsonl-add-column');
    addButton.title = 'Add column';
    add.append(addButton);
  }
  names.append(add);
  queries.append(element('td', '', 'jsonl-filler'));
  queries.hidden = !showFilters;
  head.replaceChildren(names, queries);
  renderSort();
}

function renderSort() {
  columns().forEach((column, index) => {
    const header = head.rows[0].cells[index + 1];
    const direction = sort?.column === column ? sort.direction : null;
    if (direction) header.setAttribute('aria-sort', direction);
    else header.removeAttribute('aria-sort');
    header.querySelector('.jsonl-arrow').replaceChildren(icon(direction === 'descending' ? 'arrow-down' : 'arrow-up'));
  });
}

function renderBody() {
  const hadFocus = body.contains(document.activeElement);
  const { scrollTop, scrollLeft } = scroll;
  body.replaceChildren(...visibleRows().map(rowElement));
  scroll.scrollTop = scrollTop;
  scroll.scrollLeft = scrollLeft;
  renderState();
  if (hadFocus) selectedElement()?.focus({ preventScroll: true });
}

function renderSelection() {
  for (const node of grid.querySelectorAll('[aria-selected="true"], .is-current')) {
    node.removeAttribute('aria-selected');
    node.classList.remove('is-current');
  }
  for (const node of body.querySelectorAll('td[tabindex="0"]')) node.tabIndex = -1;
  const node = selectedElement();
  if (node) {
    node.setAttribute('aria-selected', 'true');
    node.parentElement.cells[0].classList.add('is-current');
    head.rows[0].cells[node.cellIndex].classList.add('is-current');
  }
  const entry = node ?? body.querySelector('td:not(.jsonl-filler)');
  if (entry) entry.tabIndex = 0;
  renderStats(node);
  renderActions();
}

function renderStats(node) {
  if (readOnly) return;
  const stats = node && layouts.get(selected.column).kind === 'number'
    ? columnStats(view.map((id) => cellOf(id, selected.column))) : null;
  get('stats').replaceChildren(...(stats ? [
    element('span', selected.column),
    element('span', `Sum ${stats.sum.toLocaleString(undefined, { maximumFractionDigits: 20 })}`),
    element('span', `Average ${stats.average.toLocaleString(undefined, { maximumFractionDigits: 20 })}`),
    // The row count stands beside it.
    ...(stats.count === view.length ? [] : [element('span', plural(stats.count, 'value'))]),
  ] : []));
}

function renderActions() {
  const locked = !doc || isLocked();
  get('undo').disabled = locked || !undoStack.length;
  get('redo').disabled = locked || !redoStack.length;
  addRowButton.disabled = locked || !doc.columns.length;
  for (const button of grid.querySelectorAll('.jsonl-add-column, .jsonl-check input')) button.disabled = locked;
}

function renderHidden() {
  const parts = [];
  const details = [];
  if (doc.skipped.length) {
    parts.push(plural(doc.skipped.length, 'line'));
    details.push(skippedSummary(doc.skipped));
  }
  const extra = doc.columns.length - MAX_COLUMNS;
  if (extra > 0) {
    parts.push(plural(extra, 'column'));
    details.push(`Only the first ${MAX_COLUMNS} columns are shown.`);
  }
  get('hidden').hidden = !parts.length;
  get('hidden').textContent = `${parts.join(' and ')} not shown`;
  get('hidden-details').textContent = details.join(' ');
}

function renderState() {
  const total = doc.rows.length;
  const filtered = isFiltered();
  const hasColumns = doc.columns.length > 0;
  grid.hidden = !hasColumns;
  get('count').textContent = filtered ? `${view.length.toLocaleString()} of ${plural(total, 'row')}` : plural(total, 'row');
  get('clear').hidden = !filtered;
  const active = [...filters.values()].filter((query) => query.trim()).length;
  get('filter-count').textContent = active ? String(active) : '';
  const action = get('empty-action');
  get('empty').hidden = hasColumns && (view.length > 0 || total === 0);
  get('empty-text').textContent = hasColumns ? 'No rows match.' : 'This table is empty.';
  action.hidden = readOnly && !hasColumns;
  action.textContent = hasColumns ? 'Clear filters' : 'Add column';
  get('more').hidden = view.length <= limit;
  renderHidden();
  renderSelection();
}

function renderAll() {
  syncLayouts();
  renderHead();
  renderBody();
  layoutColumns();
}

function computeView() {
  syncLayouts();
  const kinds = new Map([...layouts].map(([column, { kind }]) => [column, kind]));
  view = selectRows(doc, { search: search.value, filters, sort, kinds }).map((line) => line.id);
}

function updateView() {
  if (!doc) return;
  finishEditing({ discardInvalid: true });
  computeView();
  limit = PAGE_ROWS;
  scroll.scrollTop = 0;
  renderBody();
}

function setSort(next) {
  sort = next;
  updateView();
  renderSort();
}

function cycleSort(column) {
  const direction = sort?.column !== column ? 'ascending' : sort.direction === 'ascending' ? 'descending' : null;
  setSort(direction && { column, direction });
}

function clearFilters() {
  search.value = '';
  filters.clear();
  if (!doc) return;
  updateView();
  renderHead();
  layoutColumns();
}

// Selection and editing

function select(id, column, { focus = false } = {}) {
  selected = { id, column };
  renderSelection();
  if (!focus) return;
  const node = selectedElement();
  node?.focus({ preventScroll: true });
  node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function moveSelection(rowDelta, columnDelta) {
  const rows = visibleRows();
  const names = columns();
  const row = Math.min(rows.length - 1, Math.max(0, rows.indexOf(selected.id) + rowDelta));
  const column = Math.min(names.length - 1, Math.max(0, names.indexOf(selected.column) + columnDelta));
  select(rows[row], names[column], { focus: true });
}

function positionOf(node) {
  return { id: Number(node.parentElement.dataset.id), column: columns()[node.cellIndex - 1] };
}

const MOVES = {
  down: [1, 0], right: [0, 1], left: [0, -1],
  ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
  Home: [0, -Infinity], End: [0, Infinity], PageUp: [-20, 0], PageDown: [20, 0],
};

function enterText(id, column, text) {
  const date = enteredDate(text, layouts.get(column).kind);
  return date ? setCellSource(doc, id, column, JSON.stringify(date)) : setCell(doc, id, column, text);
}

function startEditing({ typed } = {}) {
  if (isLocked() || !finishEditing()) return;
  const node = selectedElement();
  if (!node) return;
  const { id, column } = selected;
  const { kind } = layouts.get(column);
  const cell = cellOf(id, column);
  if (kind === 'boolean' && (isBlank(cell) || cell.type === 'boolean')) {
    if (typed === undefined) toggleSelected();
    return;
  }
  editor = openEditor({
    node, kind, cell, typed,
    label: `${column}, line ${lineIndex.get(id) + 1}`,
    choices: kind === 'choice' ? [...valueCounts(columnCells(column)).keys()] : [],
    commit: ({ text, source }) => apply(source === undefined
      ? enterText(id, column, text) : setCellSource(doc, id, column, source)),
    close: (move) => {
      editor = null;
      refreshCell(id, column);
      // A blur already moved the focus elsewhere.
      if (move === 'stay') select(id, column, { focus: true });
      else if (move) {
        selected = { id, column };
        moveSelection(...MOVES[move]);
      }
    },
  });
}

function finishEditing(options) {
  return editor ? editor.finish(null, options) : true;
}

// Shows a changed cell. The first value decides how an empty column is shown.
function refreshCell(id, column) {
  if (layouts.get(column).kind === 'empty' && !isBlank(cellOf(id, column))) {
    layouts.delete(column);
    renderAll();
    return;
  }
  const node = cellElement(id, column);
  if (node) renderCell(node, id, column);
  renderStats(selectedElement());
  renderActions();
}

function changeSelected(change) {
  const node = selectedElement();
  if (isLocked() || !node || !finishEditing()) return;
  const { id, column } = selected;
  const next = change({ id, column, cell: cellOf(id, column), kind: layouts.get(column).kind });
  if (next === doc) return;
  apply(next);
  refreshCell(id, column);
  selectedElement()?.focus({ preventScroll: true });
}

function toggleSelected() {
  changeSelected(({ id, column, cell }) => setCellSource(doc, id, column, cell?.text === 'true' ? 'false' : 'true'));
}

function clearSelected() {
  changeSelected(({ id, column, cell, kind }) => (isBlank(cell) ? doc
    : setCellSource(doc, id, column, kind === 'list' && cell.type === 'json' ? '[]' : 'null')));
}

function pasteSelected(text) {
  try {
    changeSelected(({ id, column, cell, kind }) => (kind === 'list' && !/^\s*[[{]/.test(text)
      && (isBlank(cell) || cell.type === 'json')
      ? setCellSource(doc, id, column, listSource(text)) : enterText(id, column, text)));
  } catch (error) {
    setStatus(`Not pasted. ${error.message}`);
  }
}

// Changes

function apply(next, note = '') {
  undoStack.push(doc);
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
  changeNote = note;
  setDocument(next);
  revision += 1;
  renderActions();
  save();
}

// Filters, sort, and selection name columns, which go with the last row that has them, with undo, or when
// another program changes the file. Returns whether the rows need to be selected again.
function forgetMissingColumns() {
  const before = [filters.size, sort];
  for (const column of filters.keys()) if (!doc.columns.includes(column)) filters.delete(column);
  if (sort && !doc.columns.includes(sort.column)) sort = null;
  if (selected && !doc.columns.includes(selected.column)) selected = null;
  return filters.size !== before[0] || sort !== before[1];
}

function restore(from, to) {
  if (isLocked() || !finishEditing() || !from.length) return;
  to.push(doc);
  setDocument(from.pop());
  changeNote = '';
  revision += 1;
  forgetMissingColumns();
  computeView();
  renderAll();
  save();
}

const undo = () => restore(undoStack, redoStack);
const redo = () => restore(redoStack, undoStack);

// Without a neighbor the new row goes to the end of the file and follows the rows on screen, even if
// the filters would hide it.
function insertRow({ before, after } = {}) {
  if (isLocked() || !finishEditing()) return;
  const id = doc.nextId;
  apply(addRow(doc, { before, after }));
  placeRow(id, before ?? after, before !== undefined);
  select(id, columns()[0], { focus: true });
  startEditing();
}

function copyRow(id) {
  if (isLocked() || !finishEditing()) return;
  const copy = doc.nextId;
  apply(duplicateRow(doc, id));
  placeRow(copy, id, false);
  select(copy, selected?.column ?? columns()[0], { focus: true });
}

function placeRow(id, neighbor, before) {
  const index = view.indexOf(neighbor);
  const position = index === -1 ? Math.min(view.length, limit) : index + (before ? 0 : 1);
  view.splice(position, 0, id);
  limit = Math.max(limit, position + 1);
  renderBody();
}

function removeRow(id) {
  if (isLocked() || !finishEditing()) return;
  const column = selected?.column ?? columns()[0];
  const position = view.indexOf(id);
  apply(deleteRow(doc, id), 'Row deleted');
  view.splice(position, 1);
  const next = view[Math.min(position, view.length - 1)];
  selected = next === undefined ? null : { id: next, column };
  if (forgetMissingColumns()) computeView();
  renderAll();
  selectedElement()?.focus({ preventScroll: true });
}

function removeColumn(column) {
  if (isLocked() || !finishEditing()) return;
  const position = columns().indexOf(column);
  apply(deleteColumn(doc, column), 'Column deleted');
  const filtered = filters.delete(column);
  const sorted = sort?.column === column;
  if (sorted) sort = null;
  const remaining = columns();
  if (selected) {
    selected = remaining.length
      ? { id: selected.id, column: remaining[Math.min(position, remaining.length - 1)] } : null;
  }
  if (filtered || sorted) computeView();
  renderAll();
  selectedElement()?.focus({ preventScroll: true });
}

// The dialog names a new column, or renames one.
let columnTask = null;

function openColumnDialog(task) {
  if (isLocked() || !finishEditing()) return;
  columnTask = task;
  const title = task.mode === 'rename' ? 'Rename column' : 'Add column';
  get('column-title').textContent = title;
  get('column-save').textContent = title;
  get('column-error').hidden = true;
  columnName.value = task.column ?? '';
  dialog.showModal();
  columnName.focus();
  columnName.select();
}

function saveColumn() {
  const { mode, column, before, after } = columnTask;
  const name = columnName.value.trim();
  const error = columnNameError(doc, name, column);
  get('column-error').textContent = error;
  get('column-error').hidden = !error;
  if (error) {
    columnName.focus();
    return;
  }
  dialog.close();
  if (name === column) return;
  if (mode === 'add') {
    const firstRow = !doc.rows.length;
    apply(addColumn(doc, name, { before, after }));
    if (firstRow) computeView();
    if (view.length) selected = { id: selectedElement() ? selected.id : view[0], column: name };
  } else {
    apply(renameColumn(doc, column, name));
    const renamed = (key) => (key === column ? name : key);
    filters = new Map([...filters].map(([key, query]) => [renamed(key), query]));
    layouts = new Map([...layouts].map(([key, layout]) => [renamed(key), layout]));
    // The old name keeps its width for undo.
    if (widths.has(column)) widths.set(name, widths.get(column));
    else widths.delete(name);
    saveWidths();
    if (sort?.column === column) sort = { ...sort, column: name };
    if (selected?.column === column) selected = { ...selected, column: name };
  }
  renderAll();
  const node = selectedElement();
  node?.focus({ preventScroll: true });
  node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Menus

function openColumnMenu(column, trigger) {
  if (conflict || !finishEditing()) return;
  const sorted = sort?.column === column;
  menu.open({
    label: `${column}, column actions`, trigger, anchor: trigger.getBoundingClientRect(),
    items: [
      { label: 'Sort ascending', action: () => setSort({ column, direction: 'ascending' }) },
      { label: 'Sort descending', action: () => setSort({ column, direction: 'descending' }) },
      ...(sorted ? [{ label: 'Clear sort', action: () => setSort(null) }] : []),
      null,
      ...(readOnly ? [] : [
        { label: 'Rename…', action: () => openColumnDialog({ mode: 'rename', column }) },
        { label: 'Insert left…', action: () => openColumnDialog({ mode: 'add', before: column }) },
        { label: 'Insert right…', action: () => openColumnDialog({ mode: 'add', after: column }) },
      ]),
      { label: 'Fit to content', action: () => fitColumn(column) },
      ...(readOnly ? [] : [null, { label: 'Delete column', danger: true, action: () => removeColumn(column) }]),
    ],
  });
}

const rowItems = (id) => [
  { label: 'Insert above', action: () => insertRow({ before: id }) },
  { label: 'Insert below', action: () => insertRow({ after: id }) },
  { label: 'Duplicate row', action: () => copyRow(id) },
  null,
  { label: 'Delete row', danger: true, action: () => removeRow(id) },
];

function openRowMenu(id, anchor, trigger) {
  if (conflict || !finishEditing()) return;
  menu.open({ label: `Line ${lineIndex.get(id) + 1}, row actions`, trigger, anchor, items: rowItems(id) });
}

function openCellMenu(id, column, anchor) {
  if (conflict || !finishEditing()) return;
  menu.open({
    label: `${column}, line ${lineIndex.get(id) + 1}`, anchor,
    items: readOnly ? [{ label: 'Copy', action: () => copyText(shownCell(id, column)) }] : [
      { label: 'Edit', action: () => startEditing() },
      { label: 'Copy', action: () => copyText(shownCell(id, column)) },
      { label: 'Clear', action: clearSelected },
      null,
      ...rowItems(id),
    ],
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus('Copied');
  } catch {
    setStatus('Not copied. Press Ctrl+C instead.');
  }
}

// Saving and loading

async function responseError(response, fallback) {
  if (response.status === 401) return new Error(SIGN_IN_AGAIN);
  const data = await response.json().catch(() => null);
  return Object.assign(new Error(data?.error || fallback), { status: response.status });
}

async function sendDocument() {
  if (!csrfToken) {
    const response = await fetch('/csrf-token', { cache: 'no-store' });
    if (!response.ok) throw await responseError(response, 'The changes could not be saved.');
    ({ csrfToken } = await response.json());
  }
  const response = await fetch(`${contentUrl}?${new URLSearchParams({ version })}`, {
    method: 'PUT',
    headers: { 'CSRF-Token': csrfToken, 'Content-Type': 'application/octet-stream' },
    body: new TextEncoder().encode(serializeDocument(doc)),
  });
  if (!response.ok) throw await responseError(response, `The changes could not be saved (HTTP ${response.status}).`);
  ({ version } = await response.json());
}

async function save() {
  if (saving || conflict) return;
  saving = true;
  setStatus('Saving…');
  try {
    while (isDirty()) {
      const sending = revision;
      await sendDocument();
      savedRevision = sending;
    }
    setStatus(changeNote ? `${changeNote}. Saved` : 'Saved');
    setAlert();
  } catch (error) {
    // A new login needs a new token.
    csrfToken = '';
    if (error.status === 412) {
      conflict = true;
      finishEditing({ discardInvalid: true });
      setStatus('');
      setAlert('This file changed on disk. Your last change was not saved.', 'Load current version',
        // Only a conflict may discard changes that are not saved.
        () => load({ force: true }));
      renderActions();
    } else {
      setStatus('Not saved');
      setAlert(error instanceof TypeError ? 'Not saved. Connection lost.' : `Not saved. ${error.message}`, 'Retry', save);
    }
  } finally {
    saving = false;
  }
}

async function load({ force = false } = {}) {
  if (!force && (editor || saving || conflict || dialog.open || isDirty())) return;
  const sequence = ++loadSequence;
  const startRevision = revision;
  const superseded = () => sequence !== loadSequence
    || (!force && (editor || saving || dialog.open || revision !== startRevision));
  try {
    const [response] = await Promise.all([fetch(contentUrl, { cache: 'no-cache' }), doc ? null : loadFonts()]);
    if (!response.ok) {
      throw response.status === 401 ? new Error(SIGN_IN_AGAIN)
        : new Error(response.status === 403 ? 'The server does not have permission to read this file.'
          : 'This file is unavailable. It may have been moved or deleted.');
    }
    const loadedVersion = response.headers.get('X-File-Version');
    if (!force && doc && loadedVersion === version) {
      await response.body.cancel();
      if (!superseded()) setAlert();
      return;
    }
    if (Number(response.headers.get('X-File-Size')) > maxBytes) {
      await response.body.cancel();
      throw new Error('This file exceeds the 5 MiB table limit.');
    }
    const bytes = await response.arrayBuffer();
    if (superseded()) return;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('This file is not valid UTF-8 JSONL.');
    }
    const first = !doc;
    // Parsed lines are numbered from zero, so the selection follows its line number.
    if (selected) selected.id = lineIndex.get(selected.id);
    setDocument(parseDocument(text));
    version = loadedVersion;
    savedRevision = revision;
    conflict = false;
    undoStack = [];
    redoStack = [];
    layouts.clear();
    forgetMissingColumns();
    setAlert();
    if (!first) setStatus('Updated from disk');
    computeView();
    const filterFocus = head.contains(document.activeElement) && document.activeElement.getAttribute('aria-label');
    renderAll();
    if (filterFocus) {
      [...head.querySelectorAll('input, select')].find((control) => control.getAttribute('aria-label') === filterFocus)
        ?.focus({ preventScroll: true });
    }
  } catch (error) {
    if (sequence !== loadSequence) return;
    setAlert(error instanceof TypeError ? 'The file could not be loaded. Check your connection.' : error.message,
      'Retry', () => load({ force: conflict }));
    if (!doc) get('empty-text').textContent = '';
  }
}

// Events

const dataCell = (target) => target.closest('td:not(.jsonl-filler)');

body.addEventListener('focusin', (event) => {
  const node = dataCell(event.target);
  if (!node || event.target !== node) return;
  const { id, column } = positionOf(node);
  if (selected?.id !== id || selected.column !== column) select(id, column);
});

// Focusing a cell selects it, so a click needs to know whether the cell was selected before.
let pressedSelected = false;
body.addEventListener('pointerdown', (event) => {
  const node = dataCell(event.target);
  pressedSelected = Boolean(node) && node === selectedElement() && node.contains(document.activeElement);
});
body.addEventListener('click', (event) => {
  const node = dataCell(event.target);
  if (!node || node.classList.contains('is-editing') || event.target.closest('.jsonl-check')) return;
  const { id, column } = positionOf(node);
  const toggles = layouts.get(column).kind === 'boolean' && cellOf(id, column)?.type === 'boolean';
  if (pressedSelected && !toggles && getSelection().isCollapsed) startEditing();
  else select(id, column, { focus: true });
});
body.addEventListener('contextmenu', (event) => {
  const node = dataCell(event.target);
  if (!node || node.classList.contains('is-editing') || conflict) return;
  event.preventDefault();
  const { id, column } = positionOf(node);
  select(id, column, { focus: true });
  openCellMenu(id, column, { left: event.clientX, top: event.clientY, bottom: event.clientY });
});
body.addEventListener('pointerover', (event) => {
  const node = dataCell(event.target);
  const value = node?.querySelector('.jsonl-value');
  if (!value) return;
  const clipped = value.scrollWidth > value.clientWidth || value.scrollHeight > value.clientHeight + 1;
  const text = clipped && shownCell(positionOf(node).id, positionOf(node).column);
  if (text) node.title = text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE)}…` : text;
  else node.removeAttribute('title');
});

body.addEventListener('keydown', (event) => {
  if (event.target !== selectedElement() || event.isComposing) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const { kind } = layouts.get(selected.column);
  if (event.key === 'Tab') return;
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    openCellMenu(selected.id, selected.column, event.target.getBoundingClientRect());
  } else if (MOVES[event.key]) moveSelection(...MOVES[event.key]);
  else if (event.key === 'Enter' || event.key === 'F2' || (event.key === ' ' && kind === 'boolean')) startEditing();
  else if (event.key === 'Delete' || event.key === 'Backspace') clearSelected();
  else if ([...event.key].length === 1 && event.key !== ' ') startEditing({ typed: event.key });
  else return;
  event.preventDefault();
});

document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || dialog.open || event.target.matches('input, textarea, select, option')) return;
  const key = event.key.toLowerCase();
  if (key === 'z' && !event.shiftKey) undo();
  else if ((key === 'z' && event.shiftKey) || key === 'y') redo();
  else return;
  event.preventDefault();
});

// Clipboard shortcuts act on the selected cell unless text on the page is selected.
const ownsClipboard = () => {
  const node = selectedElement();
  return node && document.activeElement === node && getSelection().isCollapsed;
};
for (const type of ['beforecopy', 'beforecut', 'beforepaste']) {
  document.addEventListener(type, (event) => { if (ownsClipboard()) event.preventDefault(); });
}
for (const type of ['copy', 'cut']) {
  document.addEventListener(type, (event) => {
    if (!ownsClipboard()) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', shownCell(selected.id, selected.column));
    if (type === 'cut') clearSelected();
  });
}
document.addEventListener('paste', (event) => {
  if (!ownsClipboard()) return;
  event.preventDefault();
  pasteSelected(event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n$/, ''));
});

function renderToggles() {
  get('toggle-filters').setAttribute('aria-pressed', String(showFilters));
  get('toggle-wrap').setAttribute('aria-pressed', String(wrapText));
  grid.classList.toggle('is-wrapped', wrapText);
  if (head.rows[1]) head.rows[1].hidden = !showFilters;
  layoutColumns();
}

search.addEventListener('input', updateView);
bindSearchShortcut(document, () => (dialog.open ? null : search));
get('clear').addEventListener('click', () => {
  clearFilters();
  search.focus({ preventScroll: true });
});
get('empty-action').addEventListener('click', () => {
  if (!doc.columns.length) openColumnDialog({ mode: 'add' });
  else clearFilters();
});
if (readOnly) {
  get('history').hidden = true;
  // The viewer has a bar of its own at the bottom, so what the footer says moves up to the search.
  const footer = get('count').parentElement;
  search.parentElement.after(get('count'));
  get('clear').after(get('hidden'), get('status'));
  footer.remove();
}
addRowButton.addEventListener('click', () => insertRow());
get('undo').addEventListener('click', undo);
get('redo').addEventListener('click', redo);
get('toggle-filters').addEventListener('click', () => {
  showFilters = !showFilters;
  writePreference(FILTERS_KEY, showFilters);
  renderToggles();
});
get('toggle-wrap').addEventListener('click', () => {
  wrapText = !wrapText;
  writePreference('wrap', wrapText);
  renderToggles();
});
get('column-cancel').addEventListener('click', () => dialog.close());
closeOnOutsideClick(dialog);
get('column-save').addEventListener('click', saveColumn);
columnName.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  saveColumn();
});
get('more').addEventListener('click', () => {
  const start = Math.min(limit, view.length);
  limit += PAGE_ROWS;
  body.append(...view.slice(start, limit).map(rowElement));
  renderState();
});
get('alert-action').addEventListener('click', () => alertAction());

window.addEventListener('focus', () => load());
// Nothing can be edited in the file viewer, so the table follows the file there.
if (readOnly) setInterval(() => { if (!document.hidden) load(); }, CHECK_INTERVAL_MS);
document.addEventListener('visibilitychange', () => {
  // Phones can suspend the page without a blur event.
  if (document.hidden) finishEditing({ focusInvalid: false });
  else load();
});
window.addEventListener('beforeunload', (event) => {
  if (isDirty() || editor?.isChanged()) event.preventDefault();
});
new ResizeObserver(layoutColumns).observe(scroll);

bindTheme();
widths = new Map(Object.entries(readPreference(widthsKey, {})).filter(([, width]) => Number.isFinite(width)));
renderToggles();
load();
