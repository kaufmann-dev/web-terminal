import { icon } from './icons.mjs';

// The folder is already the label of a session at a prompt in the home folder or in /.
export function sessionDetails({ label, program, directory }) {
  return [program, directory === label ? null : directory].filter(Boolean).join(' · ');
}

// Spinners and status glyphs that lead a program's title change constantly but are not in the label.
export function titleText(title) {
  return title.replace(/^[^\p{L}\p{N}]+/u, '').trim();
}

function createButton(iconName, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button icon-button-small';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(iconName));
  button.addEventListener('click', onClick);
  return button;
}

// Rows are kept and updated, so a refresh neither moves keyboard focus nor swallows a click.
export function createSessionList(container, { onOpen, onDelete, onRename, onMove }) {
  const rows = new Map();
  let editor = null;
  const empty = document.createElement('p');
  empty.className = 'session-list-empty';
  empty.textContent = 'No sessions yet.';

  function createRow(id) {
    const row = document.createElement('div');
    row.className = 'session-row';
    row.setAttribute('role', 'listitem');

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'session-open';
    const label = document.createElement('span');
    label.className = 'session-row-name';
    const details = document.createElement('span');
    details.className = 'session-row-details';
    open.append(label, details);
    open.addEventListener('click', () => onOpen(id));

    const edit = createButton('pencil', 'Rename or move', () => startEditing(id));
    const remove = createButton('x', 'Delete', () => onDelete(id));
    remove.classList.add('session-delete');

    row.append(open, edit, remove);
    row.addEventListener('focusout', (event) => {
      if (editor?.id === id && !row.contains(event.relatedTarget)) stopEditing();
    });
    return { row, open, label, details, edit, remove, session: null };
  }

  function startEditing(id) {
    const { row, session } = rows.get(id);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'field session-name-input';
    input.maxLength = 80;
    input.autocomplete = 'off';
    input.value = session.name ?? '';
    input.placeholder = session.name ? 'Automatic name' : session.label;
    input.setAttribute('aria-label', 'Session name');
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
      event.preventDefault();
      stopEditing({ save: event.key === 'Enter' });
      rows.get(id).edit.focus();
    });

    // At the ends the arrows stay focusable, because losing focus closes the editor.
    const move = (offset) => (event) => {
      if (event.currentTarget.getAttribute('aria-disabled') !== 'true') onMove(id, offset);
    };
    const up = createButton('arrow-up', 'Move up', move(-1));
    const down = createButton('arrow-down', 'Move down', move(1));
    // Keeps the focus, and with it a phone's keyboard, where it is.
    for (const button of [up, down]) button.addEventListener('mousedown', (event) => event.preventDefault());

    row.replaceChildren(input, up, down);
    editor = { id, input, up, down };
    updateArrows();
    input.focus();
    input.select();
  }

  function stopEditing({ save = true } = {}) {
    const { id, input } = editor;
    const { row, open, edit, remove, session } = rows.get(id);
    editor = null;
    row.replaceChildren(open, edit, remove);
    const name = input.value.trim();
    if (save && name !== (session.name ?? '')) onRename(id, name);
  }

  function updateArrows() {
    if (!editor) return;
    const { row } = rows.get(editor.id);
    editor.up.setAttribute('aria-disabled', String(row === container.firstElementChild));
    editor.down.setAttribute('aria-disabled', String(row === container.lastElementChild));
  }

  return function render(sessions, { activeId, busy }) {
    const ids = new Set(sessions.map((session) => session.id));
    for (const [id, { row }] of rows) {
      if (!ids.has(id)) {
        if (editor?.id === id) editor = null;
        row.remove();
        rows.delete(id);
      }
    }
    if (sessions.length) empty.remove();
    else container.append(empty);
    sessions.forEach((session, index) => {
      if (!rows.has(session.id)) rows.set(session.id, createRow(session.id));
      const entry = rows.get(session.id);
      const { row, open, label, details, edit, remove } = entry;
      entry.session = session;
      const active = session.id === activeId;
      row.classList.toggle('is-active', active);
      if (active) open.setAttribute('aria-current', 'true');
      else open.removeAttribute('aria-current');
      label.textContent = session.label;
      details.textContent = sessionDetails(session);
      open.title = [session.label, details.textContent].filter(Boolean).join('\n');
      edit.hidden = !active;
      remove.title = `Delete ${session.label}`;
      remove.setAttribute('aria-label', `Delete terminal session ${session.label}`);
      remove.disabled = busy;
      // Moving an element drops its focus, so the others move around the row that has it.
      if (row.contains(document.activeElement)) {
        while (container.children[index] !== row) container.append(container.children[index]);
      } else if (container.children[index] !== row) {
        container.insertBefore(row, container.children[index] ?? null);
      }
    });
    updateArrows();
  };
}
