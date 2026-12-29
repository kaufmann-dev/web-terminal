import { closeOnOutsideClick } from './dialogs.mjs';
import { createFolderBrowser, filterEntries, folderName, settledSoon } from './folder-browser.mjs';
import { icon } from './icons.mjs';

// A path as the session list shows it.
export function shortPath(path, home) {
  if (path === home) return '~';
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

// Starts a session in a folder that is chosen in the dialog, which opens in the home folder. `startSession` resolves
// once the session exists.
export function bindSessionFolder({ document, apiRequest, startSession, closeSidebar, isMobile }) {
  const get = (id) => document.getElementById(id);
  const dialog = get('folder-dialog');
  const opener = get('choose-folder-btn');
  const error = get('folder-error');
  const open = get('folder-open');
  let home = null;
  let recent = [];
  let starting = false;
  let started = false;

  const setError = (message = '') => {
    error.textContent = message;
    error.hidden = !message;
  };
  const element = (tag, className, ...children) => {
    const node = document.createElement(tag);
    node.className = className;
    node.append(...children);
    return node;
  };

  function recentEntry({ name, path }) {
    const short = shortPath(path, home);
    const row = element('button', 'files-row', icon('rotate-ccw-clock'), element('span', 'files-text',
      element('span', 'files-name', name), element('span', 'files-details files-path', element('span', '', short))));
    row.type = 'button';
    row.title = `New session in ${short}`;
    row.addEventListener('click', () => start(path));
    return element('div', 'files-entry', row);
  }

  const browser = createFolderBrowser({
    document,
    slot: get('folder-choice'),
    apiRequest,
    setError,
    leadingRows({ directory, query }) {
      const listed = directory === home ? filterEntries(recent, query) : [];
      return listed.length ? [element('p', 'files-heading', 'Recent'), ...listed.map(recentEntry), element('p', 'files-heading', 'Folders')] : [];
    },
    onChange: render,
  });

  function render() {
    open.disabled = starting || !browser.settled;
    const { directory } = browser;
    if (directory) open.firstElementChild.textContent = `Open in ${directory === home ? '~' : directory === '/' ? '/' : folderName(directory)}`;
  }

  async function start(directory) {
    if (starting) return;
    starting = true;
    setError();
    render();
    try {
      await startSession(directory);
      started = true;
      dialog.close();
    } catch (failure) {
      setError(failure.message);
    } finally {
      starting = false;
      render();
    }
  }

  // The recent folders are only a shortcut, so the dialog works without them.
  async function loadHome() {
    const [directory, folders] = await Promise.all([
      browser.browse('~'),
      apiRequest('/api/recent-folders').then((data) => data.folders, () => []),
    ]);
    if (directory) home = directory;
    recent = folders.map((path) => ({ name: folderName(path), path }));
    browser.renderEntries();
    render();
  }

  opener.addEventListener('click', async () => {
    closeSidebar();
    await settledSoon(loadHome());
    if (dialog.open) return;
    started = false;
    dialog.showModal();
    browser.shown();
  });
  open.addEventListener('click', () => { if (browser.settled) start(browser.directory); });
  get('folder-close').addEventListener('click', () => dialog.close());
  closeOnOutsideClick(dialog);
  dialog.addEventListener('close', () => {
    browser.stopEditingPath();
    // The terminal of a started session takes the focus itself, except on phones, where that would open the keyboard.
    if (isMobile()) get('sidebar-toggle').focus({ preventScroll: true });
    else if (!started) opener.focus({ preventScroll: true });
  });
}
