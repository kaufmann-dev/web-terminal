import {
  addColumn, addRow, columnNameError, deleteColumn, deleteRow, parseDocument, renameColumn,
  selectRows, serializeDocument, setCell, skippedSummary,
} from './jsonl-document.mjs';

const PAGE_ROWS = 500;
const MAX_COLUMNS = 200;
const MAX_CELL_TEXT = 500;
const MAX_UNDO = 100;
const SIGN_IN_AGAIN = 'Your login session has expired. Sign in again in another tab, then retry.';

const get = (id) => document.getElementById(`jsonl-${id}`);
const root = document.getElementById('jsonl');
const { contentUrl } = root.dataset;
const maxBytes = Number(root.dataset.maxBytes);
const grid = get('grid');
const head = grid.tHead;
const body = grid.tBodies[0];
const scroll = get('scroll');
const search = get('search');
const dialog = get('column-dialog');
const columnName = get('column-name');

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

let version = '';
let revision = 0;
let savedRevision = 0;
let saving = false;
let conflict = false;
let csrfToken = '';
let loadSequence = 0;

const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const columns = () => doc.columns.slice(0, MAX_COLUMNS);
const visibleRows = () => view.slice(0, limit);
const lineOf = (id) => doc.lines[lineIndex.get(id)];
const isDirty = () => revision !== savedRevision;

function setStatus(text, { error = false } = {}) {
  get('status').textContent = text;
  get('status').dataset.error = String(error);
  get('retry').hidden = !error;
}

function setAlert(text = '', action = '') {
  get('alert-text').textContent = text;
  get('reload').textContent = action;
  get('alert').hidden = !text;
}

function setDocument(next) {
  doc = next;
  lineIndex = new Map(doc.lines.map((line, index) => [line.id, index]));
}

// Rendering

function cellElement(id, column) {
  const row = body.querySelector(`tr[data-id="${id}"]`);
  return row?.cells[columns().indexOf(column) + 1] ?? null;
}

function selectedElement() {
  return selected && cellElement(selected.id, selected.column);
}

function fillCell(node, cell) {
  const text = cell?.text ?? '';
  node.dataset.type = cell?.type ?? 'null';
  node.classList.remove('is-editing');
  node.replaceChildren(element('div', text.length > MAX_CELL_TEXT ? `${text.slice(0, MAX_CELL_TEXT)}…` : text, 'jsonl-value'));
}

function rowElement(id) {
  const line = lineOf(id);
  const row = element('tr');
  row.dataset.id = id;
  const number = element('th', String(lineIndex.get(id) + 1));
  number.scope = 'row';
  row.append(number);
  for (const column of columns()) {
    const node = element('td');
    node.tabIndex = -1;
    fillCell(node, line.cells.get(column));
    row.append(node);
  }
  return row;
}

function renderHead() {
  const names = element('tr');
  const queries = element('tr', '', 'jsonl-filters');
  const number = element('th', 'Line');
  number.scope = 'col';
  names.append(number);
  queries.append(element('td'));
  for (const column of columns()) {
    const header = element('th');
    header.scope = 'col';
    const direction = sort?.column === column ? sort.direction : null;
    if (direction) header.setAttribute('aria-sort', direction);
    const button = element('button');
    button.type = 'button';
    button.append(element('span', column));
    const arrow = element('span', direction === 'ascending' ? '▲' : direction === 'descending' ? '▼' : '', 'jsonl-arrow');
    arrow.setAttribute('aria-hidden', 'true');
    button.append(arrow);
    button.addEventListener('click', () => cycleSort(column));
    header.append(button);
    names.append(header);

    const filter = element('td');
    const input = element('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.autocapitalize = 'none';
    input.spellcheck = false;
    input.placeholder = 'Filter';
    input.value = filters.get(column) ?? '';
    input.setAttribute('aria-label', `Filter ${column}`);
    input.addEventListener('input', () => {
      filters.set(column, input.value);
      updateView();
    });
    filter.append(input);
    queries.append(filter);
  }
  head.replaceChildren(names, queries);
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
  for (const node of body.querySelectorAll('td[aria-selected="true"]')) {
    node.removeAttribute('aria-selected');
    node.tabIndex = -1;
  }
  for (const node of body.querySelectorAll('td[tabindex="0"]')) node.tabIndex = -1;
  const node = selectedElement();
  if (node) node.setAttribute('aria-selected', 'true');
  const entry = node ?? body.rows[0]?.cells[1];
  if (entry) entry.tabIndex = 0;
  renderActions();
}

function renderActions() {
  const locked = !doc || conflict;
  const cell = selectedElement();
  get('undo').disabled = locked || !undoStack.length;
  get('add-row').disabled = locked || !doc.columns.length;
  get('delete-row').disabled = locked || !cell;
  get('add-column').disabled = locked;
  get('rename-column').disabled = locked || !cell;
  get('delete-column').disabled = locked || !cell;
}

function renderState() {
  const total = doc.rows.length;
  const filtered = Boolean(search.value.trim()) || [...filters.values()].some((query) => query.trim());
  grid.hidden = !doc.columns.length;
  get('count').textContent = `${filtered ? `${view.length.toLocaleString()} of ` : ''}${total.toLocaleString()} row${total === 1 ? '' : 's'}`;
  get('clear').hidden = !filtered && !sort;
  get('empty').hidden = view.length > 0 && doc.columns.length > 0;
  get('empty').textContent = !total ? 'This file has no rows.'
    : doc.columns.length ? 'No rows match the filters.' : 'This file has no columns.';
  get('more').hidden = view.length <= limit;
  const notices = [skippedSummary(doc.skipped)];
  if (doc.columns.length > MAX_COLUMNS) {
    notices.push(`Showing the first ${MAX_COLUMNS} of ${doc.columns.length.toLocaleString()} columns.`);
  }
  get('notice').textContent = notices.filter(Boolean).join(' ');
  get('notice').hidden = !get('notice').textContent;
  renderSelection();
}

function renderAll() {
  renderHead();
  renderBody();
}

function computeView() {
  view = selectRows(doc, { search: search.value, filters, sort }).map((line) => line.id);
}

function updateView() {
  if (!doc) return;
  finishEditing({ discardInvalid: true });
  computeView();
  limit = PAGE_ROWS;
  scroll.scrollTop = 0;
  renderBody();
}

function cycleSort(column) {
  const direction = sort?.column !== column ? 'ascending' : sort.direction === 'ascending' ? 'descending' : null;
  sort = direction && { column, direction };
  updateView();
  renderHead();
  // The header was rebuilt, so the button that was pressed needs its focus back.
  head.rows[0].cells[columns().indexOf(column) + 1].firstChild.focus({ preventScroll: true });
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

function startEditing() {
  if (conflict || !finishEditing()) return;
  const node = selectedElement();
  if (!node) return;
  const { id, column } = selected;
  const textarea = element('textarea');
  textarea.value = lineOf(id).cells.get(column)?.text ?? '';
  textarea.spellcheck = false;
  textarea.autocapitalize = 'none';
  textarea.setAttribute('aria-label', `${column}, line ${lineIndex.get(id) + 1}`);
  const resize = () => {
    const lines = textarea.value.split('\n').reduce((sum, line) => sum + Math.ceil((line.length + 1) / 40), 0);
    textarea.rows = Math.min(12, Math.max(1, lines));
  };
  resize();
  // A textarea normalizes line endings, so the starting value is what it reports.
  editor = { id, column, node, textarea, initial: textarea.value };
  textarea.addEventListener('input', resize);
  textarea.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeEditor();
      select(id, column, { focus: true });
    } else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      if (!finishEditing()) return;
      if (event.key === 'Tab') moveSelection(0, event.shiftKey ? -1 : 1);
      else select(id, column, { focus: true });
    }
  });
  textarea.addEventListener('blur', () => finishEditing({ focusInvalid: false }));
  node.classList.add('is-editing');
  node.replaceChildren(textarea);
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function closeEditor() {
  const { id, column, node } = editor;
  editor = null;
  fillCell(node, lineOf(id).cells.get(column));
}

// Returns false while the editor stays open because its value is invalid.
function finishEditing({ discardInvalid = false, focusInvalid = true } = {}) {
  if (!editor) return true;
  const { id, column, node, textarea, initial } = editor;
  if (textarea.value !== initial) {
    try {
      const next = setCell(doc, id, column, textarea.value);
      editor = null;
      apply(next);
      fillCell(node, lineOf(id).cells.get(column));
      return true;
    } catch (error) {
      if (!discardInvalid) {
        textarea.setAttribute('aria-invalid', 'true');
        node.querySelector('.jsonl-cell-error')?.remove();
        const message = element('p', error.message, 'jsonl-cell-error');
        message.setAttribute('role', 'alert');
        node.append(message);
        if (focusInvalid) textarea.focus({ preventScroll: true });
        return false;
      }
    }
  }
  closeEditor();
  return true;
}

// Changes

function apply(next) {
  undoStack.push(doc);
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  setDocument(next);
  revision += 1;
  renderActions();
  save();
}

function undo() {
  if (conflict || !finishEditing() || !undoStack.length) return;
  setDocument(undoStack.pop());
  revision += 1;
  computeView();
  renderAll();
  save();
}

function insertRow() {
  if (!finishEditing()) return;
  apply(addRow(doc));
  const { id } = doc.lines.at(-1);
  // The new row follows the rows on screen even if the filters would hide it.
  const position = Math.min(view.length, limit);
  view.splice(position, 0, id);
  limit = Math.max(limit, position + 1);
  body.append(rowElement(id));
  renderState();
  select(id, columns()[0], { focus: true });
  startEditing();
}

function removeRow() {
  if (!finishEditing() || !selectedElement()) return;
  const { id, column } = selected;
  const position = view.indexOf(id);
  apply(deleteRow(doc, id));
  view.splice(position, 1);
  const next = view[Math.min(position, view.length - 1)];
  selected = next === undefined || !doc.columns.includes(column) ? null : { id: next, column };
  renderAll();
  selectedElement()?.focus({ preventScroll: true });
}

function removeColumn() {
  if (!finishEditing() || !selectedElement()) return;
  const { id, column } = selected;
  const position = columns().indexOf(column);
  apply(deleteColumn(doc, column));
  const filtered = filters.delete(column);
  const sorted = sort?.column === column;
  if (sorted) sort = null;
  const remaining = columns();
  selected = remaining.length ? { id, column: remaining[Math.min(position, remaining.length - 1)] } : null;
  if (filtered || sorted) computeView();
  renderAll();
  selectedElement()?.focus({ preventScroll: true });
}

function openColumnDialog(current = null) {
  if (!finishEditing()) return;
  dialog.dataset.current = current ?? '';
  dialog.dataset.mode = current === null ? 'add' : 'rename';
  get('column-title').textContent = current === null ? 'Add column' : 'Rename column';
  get('column-save').textContent = current === null ? 'Add column' : 'Rename column';
  get('column-error').hidden = true;
  columnName.value = current ?? '';
  dialog.showModal();
  columnName.focus();
  columnName.select();
}

function saveColumn() {
  const current = dialog.dataset.mode === 'rename' ? dialog.dataset.current : null;
  const name = columnName.value.trim();
  const error = columnNameError(doc, name, current);
  get('column-error').textContent = error;
  get('column-error').hidden = !error;
  if (error) {
    columnName.focus();
    return;
  }
  dialog.close();
  if (name === current) return;
  if (current === null) {
    const firstRow = !doc.rows.length;
    apply(addColumn(doc, name));
    if (firstRow) computeView();
    if (view.length) selected = { id: selectedElement() ? selected.id : view[0], column: name };
  } else {
    apply(renameColumn(doc, current, name));
    filters = new Map([...filters].map(([column, query]) => [column === current ? name : column, query]));
    if (sort?.column === current) sort = { ...sort, column: name };
    selected = { ...selected, column: name };
  }
  renderAll();
  const node = selectedElement();
  node?.focus({ preventScroll: true });
  node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
    setStatus('Saved');
  } catch (error) {
    // A new login needs a new token.
    csrfToken = '';
    if (error.status === 412) {
      conflict = true;
      finishEditing({ discardInvalid: true });
      setStatus('');
      setAlert('This file changed on disk. Your last change was not saved.', 'Load current version');
      renderActions();
    } else {
      setStatus(error instanceof TypeError ? 'Not saved. Connection lost.' : `Not saved. ${error.message}`, { error: true });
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
    const response = await fetch(contentUrl, { cache: 'no-store' });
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
    if (Number(response.headers.get('Content-Length')) > maxBytes) {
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
    for (const column of filters.keys()) if (!doc.columns.includes(column)) filters.delete(column);
    if (sort && !doc.columns.includes(sort.column)) sort = null;
    setAlert();
    if (!first) setStatus('Updated from disk');
    computeView();
    const filterFocus = head.contains(document.activeElement) && document.activeElement.getAttribute('aria-label');
    renderAll();
    if (filterFocus) {
      [...head.querySelectorAll('input')].find((input) => input.getAttribute('aria-label') === filterFocus)
        ?.focus({ preventScroll: true });
    }
  } catch (error) {
    if (sequence !== loadSequence) return;
    setAlert(error instanceof TypeError ? 'The file could not be loaded. Check your connection.' : error.message, 'Retry');
    if (!doc) get('empty').textContent = '';
  }
}

// Events

body.addEventListener('focusin', (event) => {
  const node = event.target.closest('td');
  if (!node || event.target !== node) return;
  const { id, column } = positionOf(node);
  if (selected?.id !== id || selected.column !== column) select(id, column);
});

// Focusing a cell selects it, so a click needs to know whether the cell was selected before.
let pressedSelected = false;
body.addEventListener('pointerdown', (event) => {
  const node = event.target.closest('td');
  pressedSelected = Boolean(node) && node === selectedElement() && node.contains(document.activeElement);
});
body.addEventListener('click', (event) => {
  const node = event.target.closest('td');
  if (!node || node.classList.contains('is-editing')) return;
  const { id, column } = positionOf(node);
  if (pressedSelected && getSelection().isCollapsed) startEditing();
  else select(id, column, { focus: true });
});

const MOVES = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
body.addEventListener('keydown', (event) => {
  if (!selectedElement() || event.ctrlKey || event.metaKey || event.altKey) return;
  if (MOVES[event.key]) moveSelection(...MOVES[event.key]);
  else if (event.key === 'Home') moveSelection(0, -Infinity);
  else if (event.key === 'End') moveSelection(0, Infinity);
  else if (event.key === 'Enter' || event.key === 'F2') startEditing();
  else return;
  event.preventDefault();
});

document.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey) || event.shiftKey
    || dialog.open || event.target.matches('input, textarea')) return;
  event.preventDefault();
  if (undoStack.length) undo();
});

search.addEventListener('input', updateView);
get('clear').addEventListener('click', () => {
  search.value = '';
  filters.clear();
  sort = null;
  renderHead();
  updateView();
  search.focus({ preventScroll: true });
});
get('undo').addEventListener('click', undo);
get('add-row').addEventListener('click', insertRow);
get('delete-row').addEventListener('click', removeRow);
get('add-column').addEventListener('click', () => openColumnDialog());
get('rename-column').addEventListener('click', () => openColumnDialog(selected.column));
get('delete-column').addEventListener('click', removeColumn);
get('column-cancel').addEventListener('click', () => dialog.close());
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
get('retry').addEventListener('click', save);
// Only a conflict may discard changes that are not saved.
get('reload').addEventListener('click', () => load({ force: conflict }));

window.addEventListener('focus', () => load());
document.addEventListener('visibilitychange', () => {
  // Phones can suspend the page without a blur event.
  if (document.hidden) finishEditing({ focusInvalid: false });
  else load();
});
window.addEventListener('beforeunload', (event) => {
  if (isDirty() || (editor && editor.textarea.value !== editor.initial)) event.preventDefault();
});

load();
