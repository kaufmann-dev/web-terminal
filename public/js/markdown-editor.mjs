import { isPlainClick } from './dialogs.mjs';
import { createFileSaver, loadError } from './file-saving.mjs';
import { restoreLineEndings } from './line-endings.mjs';
import { bindTheme } from './theme.mjs';

const SAVE_DELAY_MS = 800;

const get = (id) => document.getElementById(`markdown-editor-${id}`);
const text = get('text');
const preview = get('preview');
const { contentUrl } = text.dataset;
const maxBytes = Number(text.dataset.maxBytes);
const saveFile = createFileSaver(contentUrl);

// The file as it was loaded or last saved, and what the field showed for it: that has other line endings.
let original = null;
let savedText = '';
let version = '';
let conflict = false;
let saving = null;
let saveTimer = null;
let loadSequence = 0;

const isDirty = () => original !== null && text.value !== savedText;

function setStatus(status) {
  get('status').textContent = status;
}

let alertAction = () => {};
function setAlert(message = '', label = '', action = () => {}) {
  get('alert-text').textContent = message;
  get('alert-action').textContent = label;
  get('keep').hidden = !conflict;
  get('alert').hidden = !message;
  alertAction = action;
}

async function saveChanges() {
  setStatus('Saving…');
  try {
    while (isDirty()) {
      const { value } = text;
      const content = restoreLineEndings(original, value);
      version = await saveFile(content, version);
      original = content;
      savedText = value;
    }
    setStatus('Saved');
    setAlert();
  } catch (error) {
    if (error.status === 412) {
      conflict = true;
      setStatus('');
      setAlert('This file changed on disk. Your last changes were not saved.', 'Load current version',
        // Only a conflict may discard changes that are not saved.
        () => load({ force: true }));
    } else {
      setStatus('Not saved');
      setAlert(error instanceof TypeError ? 'Not saved. Connection lost.' : `Not saved. ${error.message}`, 'Retry', save);
    }
  }
}

// Resolves when nothing is left to save or saving has failed. A running save also takes what is typed meanwhile.
async function save() {
  clearTimeout(saveTimer);
  if (!saving && isDirty() && !conflict) saving = saveChanges().finally(() => { saving = null; });
  await saving;
}

async function load({ force = false } = {}) {
  const blocked = () => !force && (saving || conflict || isDirty());
  if (blocked()) return;
  const sequence = ++loadSequence;
  const startVersion = version;
  const superseded = () => sequence !== loadSequence || version !== startVersion || blocked();
  try {
    const response = await fetch(contentUrl, { cache: 'no-cache' });
    if (!response.ok) throw loadError(response);
    const loadedVersion = response.headers.get('X-File-Version');
    if (!force && original !== null && loadedVersion === version) {
      await response.body?.cancel();
      if (!superseded()) setAlert();
      return;
    }
    if (Number(response.headers.get('X-File-Size')) > maxBytes) {
      await response.body.cancel();
      throw new Error('This file exceeds the 512 KiB preview limit.');
    }
    const bytes = await response.arrayBuffer();
    if (superseded()) return;
    let content;
    try {
      // A byte order mark stays in the text, so that saving keeps it.
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error('This file is not valid UTF-8 Markdown.');
    }
    const first = original === null;
    const { selectionStart, selectionEnd, scrollTop } = text;
    text.value = content;
    text.setSelectionRange(selectionStart, selectionEnd);
    text.scrollTop = scrollTop;
    text.readOnly = false;
    original = content;
    savedText = text.value;
    version = loadedVersion;
    conflict = false;
    setAlert();
    setStatus(first ? '' : 'Updated from disk');
  } catch (error) {
    if (sequence !== loadSequence) return;
    if (original === null) setStatus('');
    setAlert(error instanceof TypeError ? 'The file could not be loaded. Check your connection.' : error.message,
      'Retry', () => load({ force: conflict }));
  }
}

// Saves the text over whatever the file contains now.
async function keepText() {
  try {
    const response = await fetch(contentUrl, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
    // An empty file has no first byte.
    if (!response.ok && response.status !== 416) throw loadError(response);
    if (!conflict) return;
    version = response.headers.get('X-File-Version');
    conflict = false;
    // The text may be back to what was saved before, but the file is not.
    savedText = null;
    await save();
  } catch (error) {
    setAlert(error instanceof TypeError ? 'Not saved. Connection lost.' : `Not saved. ${error.message}`, 'Load current version',
      () => load({ force: true }));
  }
}

const refresh = () => (isDirty() ? save() : load());

text.addEventListener('input', () => {
  if (!saving) setStatus('');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, SAVE_DELAY_MS);
});
text.addEventListener('blur', save);
document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
  event.preventDefault();
  save();
});
preview.addEventListener('click', async (event) => {
  if (!isPlainClick(event)) return;
  event.preventDefault();
  await save();
  if (!isDirty() && !conflict) window.location.assign(preview.href);
});
get('alert-action').addEventListener('click', () => alertAction());
get('keep').addEventListener('click', keepText);
window.addEventListener('focus', refresh);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) save();
  else refresh();
});
window.addEventListener('beforeunload', (event) => {
  if (isDirty()) event.preventDefault();
});

bindTheme();
setStatus('Loading…');
load();
