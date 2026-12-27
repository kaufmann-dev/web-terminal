// Other clicks keep what the browser does with a link, such as opening a new tab.
export function isPlainClick(event) {
  return event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
}

// Closes a modal dialog when its surroundings are clicked. A press that starts inside, such as
// selecting text past the edge, does not close it.
export function closeOnOutsideClick(dialog, canClose = () => true) {
  const outside = (event) => {
    if (event.target !== dialog) return false;
    const { left, top, right, bottom } = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => { pressedOutside = outside(event); });
  dialog.addEventListener('click', (event) => {
    if (pressedOutside && outside(event) && canClose()) dialog.close();
    pressedOutside = false;
  });
}

// Focuses the search field that `findSearch` returns on Ctrl+K, or on Cmd+K on a Mac. Without a field the
// key keeps its meaning, because shells delete to the end of the line with it.
export function bindSearchShortcut(document, findSearch) {
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
    const search = findSearch();
    if (!search) return;
    event.preventDefault();
    search.focus();
    search.select();
  });
}

// The search field of the topmost open dialog, or of the table that the dialog frames.
export function dialogSearch(document) {
  const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  return dialog?.querySelector('input[type="search"]')
    ?? dialog?.querySelector('iframe')?.contentDocument?.getElementById('jsonl-search');
}
