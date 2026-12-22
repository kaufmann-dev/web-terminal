import { listSource, listText } from './jsonl-columns.mjs';
import { dateText, isDate, parseDate } from './jsonl-dates.mjs';
import { isBlank } from './jsonl-document.mjs';
import { icon } from './icons.mjs';

const NEW_VALUE = 'new';
const VALUE_PREFIX = 'value:';

function textControl({ text, typed, numeric, toChange }) {
  const control = document.createElement('textarea');
  control.rows = 1;
  control.spellcheck = false;
  control.autocapitalize = 'none';
  if (numeric) control.inputMode = 'decimal';
  control.value = text;
  // A textarea normalizes line endings, so the starting value is what it reports.
  const initial = control.value;
  if (typed !== undefined) control.value = typed;
  // Browsers without field-sizing need the number of rows.
  const resize = () => {
    const lines = control.value.split('\n').reduce((sum, line) => sum + Math.ceil((line.length + 1) / 40), 0);
    control.rows = Math.min(12, lines);
  };
  resize();
  control.addEventListener('input', resize);
  return {
    control,
    read: () => (control.value === initial ? null : toChange(control.value)),
    ready() { control.setSelectionRange(control.value.length, control.value.length); },
  };
}

// A native date input orders its fields by the browser's language, so it only provides the calendar.
function dateControl({ cell, typed }) {
  const current = cell?.text ?? '';
  const control = document.createElement('input');
  control.type = 'text';
  control.inputMode = 'decimal';
  control.autocomplete = 'off';
  control.placeholder = 'DD.MM.YYYY';
  control.value = typed ?? (current && dateText(current));

  const picker = document.createElement('input');
  picker.type = 'date';
  picker.tabIndex = -1;
  picker.setAttribute('aria-hidden', 'true');
  picker.addEventListener('input', () => {
    control.value = picker.value && dateText(picker.value);
    control.focus({ preventScroll: true });
  });
  const showPicker = () => {
    picker.value = parseDate(control.value) ?? '';
    try { picker.showPicker(); } catch { /* The date can be typed. */ }
  };

  const button = document.createElement('button');
  button.type = 'button';
  button.tabIndex = -1;
  button.title = 'Open calendar (Alt+Down)';
  button.setAttribute('aria-label', 'Open calendar');
  button.append(icon('calendar'));
  // The text keeps the focus, which would otherwise end the edit.
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', showPicker);
  control.addEventListener('keydown', (event) => {
    if (!event.altKey || event.key !== 'ArrowDown') return;
    event.preventDefault();
    showPicker();
  });

  const node = document.createElement('div');
  node.className = 'jsonl-date';
  node.append(control, picker, button);
  return {
    control,
    node,
    read() {
      const entered = control.value.trim();
      const date = entered && parseDate(entered);
      if (date === null) throw new Error('Enter a date such as 31.12.2026.');
      if (date === current) return null;
      return { source: date ? JSON.stringify(date) : 'null' };
    },
    ready() { if (typed === undefined) control.select(); },
  };
}

function choiceControl({ cell, choices, typed, onNew, onPick }) {
  const control = document.createElement('select');
  const current = cell?.text ?? '';
  const values = !current || choices.includes(current) ? choices : [current, ...choices];
  control.append(new Option('Empty', ''), ...values.map((value) => new Option(value, VALUE_PREFIX + value)),
    new Option('New value…', NEW_VALUE));
  const match = typed && values.find((value) => value.toLowerCase().startsWith(typed.toLowerCase()));
  const selected = match || current;
  control.value = selected ? VALUE_PREFIX + selected : '';
  control.addEventListener('change', () => (control.value === NEW_VALUE ? onNew() : onPick()));
  const node = document.createElement('div');
  node.className = 'jsonl-choice';
  node.append(control, icon('chevron-down'));
  return {
    control,
    node,
    // A pick is stored at once, so leaving the list without one changes nothing.
    discardOnBlur: true,
    read() {
      if (control.value === NEW_VALUE) return null;
      const value = control.value.slice(VALUE_PREFIX.length);
      if (value === current) return null;
      return { source: value ? JSON.stringify(value) : 'null' };
    },
    ready() {
      // Opening the list needs a recent user action and browser support; the focused list works
      // without it.
      try { control.showPicker(); } catch { /* The user opens it. */ }
    },
  };
}

// Mounts an editor over a cell. `commit` stores a change, { text } or { source }, and throws when the
// value is invalid. `close` runs once the editor is done, with the direction to move the selection.
export function openEditor({ node, label, kind, cell, choices, typed, commit, close }) {
  const wrapper = document.createElement('div');
  wrapper.className = 'jsonl-editor';
  let active = null;
  let open = true;
  let mounting = false;

  const text = (options = {}) => textControl({ text: cell?.text ?? '', typed, toChange: (value) => ({ text: value }), ...options });

  function createControl() {
    if (kind === 'choice' && (!cell || cell.type === 'string' || isBlank(cell))) {
      return choiceControl({ cell, choices, typed,
        onNew: () => mount(text({ text: '', typed: undefined, toChange: (value) => ({ source: JSON.stringify(value) }) })),
        onPick: () => finish('stay') });
    }
    if (kind === 'date' && (isBlank(cell) || isDate(cell.text))) return dateControl({ cell, typed });
    if (kind === 'list' && (isBlank(cell) || listText(cell) !== null)) {
      return text({ text: cell?.type === 'json' ? listText(cell) : '', toChange: (value) => ({ source: listSource(value) }) });
    }
    return text({ numeric: kind === 'number' });
  }

  function showError(message) {
    active.control.setAttribute('aria-invalid', 'true');
    wrapper.querySelector('p')?.remove();
    const error = document.createElement('p');
    error.setAttribute('role', 'alert');
    error.textContent = message;
    wrapper.append(error);
  }

  // Returns false while the editor stays open because its value is invalid.
  function finish(move, { discardInvalid = false, focusInvalid = true } = {}) {
    if (!open) return true;
    try {
      const change = active.read();
      if (change) commit(change);
    } catch (error) {
      if (!discardInvalid) {
        showError(error.message);
        if (focusInvalid) active.control.focus({ preventScroll: true });
        return false;
      }
    }
    open = false;
    close(move);
    return true;
  }

  function cancel(move) {
    open = false;
    close(move);
  }

  function mount(next) {
    mounting = true;
    active = next;
    const { control, node: content = control } = next;
    control.setAttribute('aria-label', label);
    content.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      // An open list picks its option with Enter and closes with Escape by itself.
      if (event.target.tagName === 'OPTION' && (event.key === 'Enter' || event.key === 'Escape')) return;
      if (event.key === 'Escape') cancel('stay');
      else if (event.key === 'Enter' && !event.shiftKey) finish('down');
      else if (event.key === 'Tab') finish(event.shiftKey ? 'left' : 'right');
      else return;
      event.preventDefault();
    });
    content.addEventListener('focusout', (event) => {
      // A native picker can take the window's focus while its control stays the active element.
      const picking = control.tagName !== 'TEXTAREA'
        && (content.contains(document.activeElement) || content.contains(event.relatedTarget));
      if (mounting || picking || !open) return;
      if (next.discardOnBlur) cancel(null);
      else finish(null, { focusInvalid: false });
    });
    wrapper.replaceChildren(content);
    control.focus({ preventScroll: true });
    mounting = false;
    next.ready();
  }

  node.classList.add('is-editing');
  node.replaceChildren(wrapper);
  mount(createControl());
  node.scrollIntoView({ block: 'nearest', inline: 'nearest' });

  return {
    finish,
    isChanged() {
      try { return active.read() !== null; } catch { return true; }
    },
  };
}
