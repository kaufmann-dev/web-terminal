import { checkWhileOpen, isPlainClick } from './dialogs.mjs';
import { icon, PREVIEW_ICONS } from './icons.mjs';
import { fileContentUrl, fileKind, fileOpenUrl } from './workspace-file-urls.mjs';

// A folder that loads faster than this shows no loading state, and a dialog opens with its list.
const LOADING_DELAY_MS = 150;
const OPEN_WAIT_MS = 200;
const CHECK_TIMEOUT_MS = 30_000;

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes || 0)} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 100 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function breadcrumbSegments(directory) {
  const segments = [{ label: '/', path: '/' }];
  let accumulated = '';
  for (const part of directory.split('/').filter(Boolean)) {
    accumulated = `${accumulated}/${part}`;
    segments.push({ label: part, path: accumulated });
  }
  return segments;
}

export function parentDirectory(directory) {
  if (!directory || directory === '/') return null;
  return directory.slice(0, directory.lastIndexOf('/')) || '/';
}

export function filterEntries(entries, query = '') {
  const needle = query.trim().toLowerCase();
  return needle
    ? entries.filter((entry) => entry.name.toLowerCase().includes(needle))
    : entries;
}

export function isHidden(entry) {
  return entry.name.startsWith('.');
}

export function folderName(directory) {
  return directory.split('/').filter(Boolean).pop() || 'root';
}

export function folderArchiveUrl(path, { includeHidden = false } = {}) {
  return `/api/files/archive?${new URLSearchParams({ path, ...(includeHidden ? { hidden: '1' } : {}) })}`;
}

export function sortEntries(entries, sortBy = 'name') {
  const compare = sortBy === 'modified'
    ? (a, b) => (b.modified - a.modified) || a.name.localeCompare(b.name)
    : (a, b) => a.name.localeCompare(b.name);
  return [...entries].sort(compare);
}

export function formatModified(ms, now = Date.now(), locale = undefined) {
  const date = new Date(ms);
  const today = new Date(now);
  if (date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate()) {
    return date.toLocaleTimeString(locale, { timeStyle: 'short' });
  }
  const options = { month: 'short', day: 'numeric' };
  if (date.getFullYear() !== today.getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString(locale, options);
}

// Waits for a list to load, but not so long that a dialog seems not to open.
export function settledSoon(loaded) {
  return Promise.race([loaded, new Promise((resolve) => { setTimeout(resolve, OPEN_WAIT_MS); })]);
}

// The folder browser of the dialogs, which takes the place of `slot`. With `openFiles` it lists files too and offers
// downloads; without it only folders are listed. `leadingRows` may add rows above those of the folder.
export function createFolderBrowser({
  document, slot, apiRequest, setError, openFiles = null, leadingRows = () => [], onChange = () => {},
}) {
  const form = document.getElementById('folder-browser').content.firstElementChild.cloneNode(true);
  slot.replaceWith(form);
  const get = (name) => form.querySelector(`.files-${name}`);
  const fields = form.querySelector('fieldset');
  const locationBar = get('location');
  const breadcrumbs = get('breadcrumbs');
  const editPath = get('edit-path');
  const pathEditor = get('path-editor');
  const pathInput = pathEditor.querySelector('input');
  const filter = form.querySelector('input[type="search"]');
  const toggleSort = get('toggle-sort');
  const toggleHidden = get('toggle-hidden');
  const downloadFolder = get('download-folder');
  const list = get('list');
  const hiddenItems = openFiles ? 'hidden files' : 'hidden folders';
  let directory = null;
  let directories = [];
  let files = [];
  let browsing = false;
  // The current list stays on screen until the new one arrives or loading takes noticeably long.
  let loading = false;
  let browseSequence = 0;
  let editingPath = false;
  // Whether the shown folder has disappeared since it was opened.
  let missing = false;
  // Dotfiles are hidden and entries sort by name by default; both choices last until the page reloads.
  let showHidden = false;
  let sortBy = 'name';
  if (!openFiles) {
    downloadFolder.previousElementSibling.remove();
    downloadFolder.remove();
  }

  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const button = (text, action, className) => {
    const node = element('button', text, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };

  function renderLocation() {
    locationBar.hidden = editingPath;
    pathEditor.hidden = !editingPath;
    breadcrumbs.replaceChildren();
    if (!directory) {
      breadcrumbs.append(element('span', browsing ? 'Loading…' : 'No folder selected', 'files-breadcrumb-placeholder'));
      return;
    }
    const segments = breadcrumbSegments(directory);
    segments.forEach((segment, index) => {
      // The root crumb is itself a slash, so the first folder follows it directly.
      if (index > 1) {
        const separator = element('span', '/', 'files-breadcrumb-separator');
        separator.setAttribute('aria-hidden', 'true');
        breadcrumbs.append(separator);
      }
      if (index === segments.length - 1) {
        const current = element('span', segment.label, 'files-breadcrumb-current');
        current.setAttribute('aria-current', 'location');
        breadcrumbs.append(current);
      } else {
        const crumb = button(segment.label, () => browse(segment.path, { focusFolders: true }), 'files-breadcrumb');
        crumb.title = segment.path;
        breadcrumbs.append(crumb);
      }
    });
    breadcrumbs.scrollLeft = breadcrumbs.scrollWidth;
    markClippedBreadcrumbs();
  }

  function markClippedBreadcrumbs() {
    breadcrumbs.classList.toggle('files-breadcrumbs-clipped', breadcrumbs.scrollLeft > 0);
  }

  // The ZIP holds what the list shows: hidden entries only while they are shown.
  function setArchiveLink(link, path) {
    const name = folderName(path);
    const label = `Download ${name} as ZIP${showHidden ? ', including hidden files' : ''}`;
    link.href = folderArchiveUrl(path, { includeHidden: showHidden });
    link.download = `${name}.zip`;
    link.title = label;
    link.setAttribute('aria-label', label);
    link.removeAttribute('aria-disabled');
  }

  // Folders, and files with a view of their own, have an icon in the accent color.
  function fillRow(row, iconName, label, { size, modified, opens = false } = {}) {
    row.classList.add('files-row');
    if (opens) row.dataset.opens = iconName;
    const text = element('span', '', 'files-text');
    text.append(element('span', label, 'files-name'));
    if (modified !== undefined) {
      const details = element('span', '', 'files-details');
      if (size !== undefined) details.append(element('span', formatBytes(size), 'files-size'));
      const date = element('span', formatModified(modified), 'files-date');
      date.title = new Date(modified).toLocaleString();
      details.append(date);
      text.append(details);
    }
    row.append(icon(iconName), text);
    return row;
  }

  function folderRow(label, target, iconName, { modified } = {}) {
    const entry = element('div', '', 'files-entry');
    const row = fillRow(button('', () => browse(target, { focusFolders: true })), iconName, label, { modified, opens: true });
    row.title = target;
    entry.append(row);
    return entry;
  }

  function folderEntry({ name, modified }) {
    const target = pathOf({ name });
    const entry = folderRow(name, target, 'folder', { modified });
    if (openFiles) {
      const download = element('a', '', 'icon-button');
      setArchiveLink(download, target);
      download.append(icon('download'));
      entry.append(download);
    }
    return entry;
  }

  function parentEntry(parent) {
    const entry = folderRow('..', parent, 'corner-left-up');
    entry.firstElementChild.setAttribute('aria-label', 'Parent folder');
    return entry;
  }

  const pathOf = ({ name }) => `${directory.replace(/\/$/, '')}/${name}`;

  // The viewer steps through the files as listed, and asks for them again to notice changes.
  function openListed(listed, index) {
    const itemsOf = (shown) => shown.map((item) => (
      { name: item.name, size: item.size, version: item.version, path: pathOf(item) }));
    openFiles({ items: itemsOf(listed), index, listItems: async () => itemsOf(visible((await requestFolder()).files)) });
  }

  function fileEntry(file, index, listed) {
    const filePath = pathOf(file);
    const entry = element('div', '', 'files-entry');
    const link = element('a');
    link.href = fileOpenUrl(filePath);
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = filePath;
    link.addEventListener('click', (event) => {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      openListed(listed, index);
    });
    const ownIcon = PREVIEW_ICONS[fileKind(file.name)];
    fillRow(link, ownIcon ?? 'file', file.name, { size: file.size, modified: file.modified, opens: Boolean(ownIcon) });
    const download = element('a', '', 'icon-button');
    download.href = fileContentUrl(filePath, { download: true });
    download.download = file.name;
    download.title = 'Download';
    download.setAttribute('aria-label', `Download ${file.name}`);
    download.append(icon('download'));
    entry.append(link, download);
    return entry;
  }

  function renderTools(hiddenCount) {
    const byTime = sortBy === 'modified';
    toggleSort.setAttribute('aria-pressed', String(byTime));
    toggleSort.title = byTime ? 'Sorted by newest first — click to sort by name' : 'Sort by newest first';
    const label = showHidden ? `Hide ${hiddenItems}`
      : hiddenCount ? `Show ${hiddenItems} (${hiddenCount} here)` : `Show ${hiddenItems}`;
    toggleHidden.setAttribute('aria-pressed', String(showHidden));
    toggleHidden.setAttribute('aria-label', label);
    toggleHidden.title = label;
    if (!openFiles) return;
    if (directory) {
      setArchiveLink(downloadFolder, directory);
    } else {
      for (const name of ['href', 'download']) downloadFolder.removeAttribute(name);
      downloadFolder.setAttribute('aria-disabled', 'true');
    }
  }

  const listed = (items) => (showHidden ? items : items.filter((item) => !isHidden(item)));
  const visible = (items) => sortEntries(filterEntries(listed(items), filter.value), sortBy);

  function renderEntries() {
    const entries = [...directories, ...files];
    const listedCount = listed(entries).length;
    const hiddenCount = entries.filter(isHidden).length;
    list.replaceChildren();
    list.setAttribute('aria-busy', String(browsing));
    renderTools(hiddenCount);
    if (loading) {
      list.append(element('p', 'Loading…', 'files-note'));
      return;
    }
    if (!directory) return;
    const parent = parentDirectory(directory);
    const rows = [...visible(directories).map(folderEntry), ...visible(files).map(fileEntry)];
    const leading = leadingRows({ directory, query: filter.value });
    list.append(...leading, ...(parent ? [parentEntry(parent)] : []), ...rows);
    if (!listedCount) {
      list.append(element('p', hiddenCount ? `Only ${openFiles ? 'hidden items' : hiddenItems} here (${hiddenCount}).`
        : openFiles ? 'This folder is empty.' : 'There are no folders in here.', 'files-note'));
    } else if (!rows.length && !leading.length) {
      list.append(element('p', 'Nothing matches the filter.', 'files-note'));
    }
  }

  // Opens a file whose path was typed. Its row has the focus first, so that closing the viewer returns there.
  function openTyped(name) {
    const shown = visible(files);
    const index = shown.findIndex((file) => file.name === name);
    list.querySelectorAll('a.files-row')[index].focus();
    openListed(shown, index);
  }

  // The content of the shown folder as it is now.
  async function requestFolder() {
    const data = await apiRequest(`/api/files?${new URLSearchParams({ path: directory })}`,
      { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (data.directory !== directory) throw new Error('The folder was replaced.');
    return data;
  }

  const rowKey = (node) => node.getAttribute('href') ?? node.title;

  // Redraws the list if the folder has changed, and keeps the filter, the scroll position, and the focus.
  async function check() {
    if (!directory || browsing || fields.disabled) return;
    const sequence = browseSequence;
    let data;
    try {
      data = await requestFolder();
    } catch (failure) {
      if (sequence !== browseSequence || failure.status !== 400) return;
      missing = true;
      setError('This folder no longer exists.');
      return;
    }
    if (sequence !== browseSequence) return;
    if (missing) setError();
    missing = false;
    const listedFiles = openFiles ? data.files : [];
    // A row that is replaced while it is pressed would miss its click.
    if (JSON.stringify([data.directories, listedFiles]) === JSON.stringify([directories, files])
      || list.matches(':active')) return;
    directories = data.directories;
    files = listedFiles;
    const { scrollTop } = list;
    const focused = list.contains(document.activeElement) ? rowKey(document.activeElement) : null;
    renderEntries();
    list.scrollTop = scrollTop;
    if (focused !== null) {
      ([...list.querySelectorAll('a, button')].find((node) => rowKey(node) === focused) ?? editPath)
        .focus({ preventScroll: true });
    }
  }

  // Resolves to the folder that is shown then, or to nothing if it failed or another one was opened meanwhile.
  async function browse(path = '', { sessionId, focusFolders = false, refresh = false } = {}) {
    const sequence = ++browseSequence;
    browsing = true;
    loading = false;
    missing = false;
    setError();
    renderLocation();
    renderEntries();
    onChange();
    const loadingTimer = setTimeout(() => {
      if (refresh || sequence !== browseSequence) return;
      loading = true;
      renderEntries();
    }, LOADING_DELAY_MS);
    let succeeded = false;
    let typedFile;
    try {
      const location = new URLSearchParams(sessionId ? { session: sessionId } : { path });
      const data = await apiRequest(`/api/files?${location}`);
      if (sequence !== browseSequence) return undefined;
      directory = data.directory;
      directories = data.directories;
      files = openFiles ? data.files : [];
      filter.value = '';
      // Leaving the path editor or closing the dialog while the folder loaded keeps the file closed.
      if (openFiles && editingPath) typedFile = data.file;
      if (typedFile && isHidden({ name: typedFile })) showHidden = true;
      succeeded = true;
    } catch (failure) {
      if (sequence !== browseSequence) return undefined;
      setError(failure.message);
    } finally {
      clearTimeout(loadingTimer);
      if (sequence === browseSequence) {
        browsing = false;
        loading = false;
        if (succeeded) editingPath = false;
        renderLocation();
        renderEntries();
        onChange();
        if (typedFile) {
          openTyped(typedFile);
        } else if (succeeded && focusFolders) {
          (list.querySelector('button') || editPath).focus({ preventScroll: true });
        }
      }
    }
    return succeeded ? directory : undefined;
  }

  function setEditingPath(editing) {
    editingPath = editing;
    renderLocation();
    onChange();
    if (editing) {
      pathInput.value = directory || '';
      pathInput.focus({ preventScroll: true });
      pathInput.select();
    } else {
      editPath.focus({ preventScroll: true });
    }
  }

  editPath.addEventListener('click', () => setEditingPath(true));
  breadcrumbs.addEventListener('scroll', markClippedBreadcrumbs, { passive: true });
  pathInput.addEventListener('keydown', (event) => {
    // Cancelling the keydown keeps the dialog open; Escape only leaves path editing.
    if (event.key !== 'Escape') return;
    event.preventDefault();
    setEditingPath(false);
  });
  filter.addEventListener('input', renderEntries);
  toggleSort.addEventListener('click', () => {
    sortBy = sortBy === 'modified' ? 'name' : 'modified';
    renderEntries();
  });
  toggleHidden.addEventListener('click', () => {
    showHidden = !showHidden;
    renderEntries();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!fields.disabled && editingPath) browse(pathInput.value, { focusFolders: true });
  });
  renderLocation();
  renderEntries();
  const startChecking = checkWhileOpen(document, form.closest('dialog'), check);

  return {
    browse,
    renderEntries,
    get directory() { return directory; },
    get browsing() { return browsing; },
    // Whether the shown folder is the one that an action beside the browser is for.
    get settled() { return Boolean(directory) && !browsing && !editingPath; },
    setDisabled(disabled) { fields.disabled = disabled; },
    // To be called when the dialog has opened: the breadcrumbs can only scroll to the current folder once visible.
    shown() {
      renderLocation();
      startChecking();
    },
    stopEditingPath() {
      if (!editingPath) return;
      editingPath = false;
      renderLocation();
      onChange();
    },
  };
}
