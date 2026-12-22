import { icon } from './icons.mjs';

// The folder is already the label of a session at a prompt in the home folder or in /.
export function sessionDetails({ label, program, directory }) {
  return [program, directory === label ? null : directory].filter(Boolean).join(' · ');
}

// Spinners and status glyphs that lead a program's title change constantly but are not in the label.
export function titleText(title) {
  return title.replace(/^[^\p{L}\p{N}]+/u, '').trim();
}

// Rows are kept and updated, so a refresh neither moves keyboard focus nor swallows a click.
export function createSessionList(container, { onOpen, onDelete }) {
  const rows = new Map();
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

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'session-delete';
    remove.append(icon('x'));
    remove.addEventListener('click', () => onDelete(id));

    row.append(open, remove);
    return { row, open, label, details, remove };
  }

  return function render(sessions, { activeId, busy }) {
    const ids = new Set(sessions.map((session) => session.id));
    for (const [id, { row }] of rows) {
      if (!ids.has(id)) {
        row.remove();
        rows.delete(id);
      }
    }
    sessions.forEach((session, index) => {
      if (!rows.has(session.id)) rows.set(session.id, createRow(session.id));
      const { row, open, label, details, remove } = rows.get(session.id);
      const active = session.id === activeId;
      row.classList.toggle('is-active', active);
      if (active) open.setAttribute('aria-current', 'true');
      else open.removeAttribute('aria-current');
      label.textContent = session.label;
      details.textContent = sessionDetails(session);
      open.title = [session.label, details.textContent].filter(Boolean).join('\n');
      remove.title = `Delete ${session.label}`;
      remove.setAttribute('aria-label', `Delete terminal session ${session.label}`);
      remove.disabled = busy;
      if (container.children[index] !== row) container.insertBefore(row, container.children[index] ?? null);
    });
    if (sessions.length) empty.remove();
    else container.append(empty);
  };
}
