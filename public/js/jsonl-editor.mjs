import { isDate, listSource, listText } from './jsonl-columns.mjs';
import { isBlank } from './jsonl-document.mjs';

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

function dateControl(cell) {
  const control = document.createElement('input');
  control.type = 'date';
  control.value = cell?.text ?? '';
  const initial = control.value;
  return {
    control,
    read() {
      if (control.validity.badInput) throw new Error('Enter a full date.');
      if (control.value === initial) return null;
      return { source: control.value ? JSON.stringify(control.value) : 'null' };
    },
    ready() {},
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
  return {
    control,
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
    if (kind === 'date' && (isBlank(cell) || isDate(cell.text))) return dateControl(cell);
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
    const { control } = next;
    control.setAttribute('aria-label', label);
    control.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') cancel('stay');
      else if (event.key === 'Enter' && !event.shiftKey) finish('down');
      else if (event.key === 'Tab') finish(event.shiftKey ? 'left' : 'right');
      else return;
      event.preventDefault();
    });
    control.addEventListener('blur', () => {
      // A native picker can take the window's focus while its control stays the active element.
      const picking = control.tagName !== 'TEXTAREA' && document.activeElement === control;
      if (mounting || picking || !open) return;
      if (next.discardOnBlur) cancel(null);
      else finish(null, { focusInvalid: false });
    });
    wrapper.replaceChildren(control);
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
