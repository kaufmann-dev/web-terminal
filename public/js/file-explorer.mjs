import { closeOnOutsideClick, isPlainClick } from './dialogs.mjs';
import { icon, PREVIEW_ICONS } from './icons.mjs';
import { fileContentUrl, fileOpenUrl, filePreviewType } from './workspace-file-urls.mjs';

// A transfer with no upload progress or response for this long is treated as a lost connection.
const STALL_MS = 30_000;
// Consecutive failures without progress retry after these delays, then the file fails.
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const cancelled = () => new DOMException('Upload cancelled.', 'AbortError');

function transferError(message) {
  return Object.assign(new Error(message), { status: 0, retryable: true });
}

function responseError({ status, data }) {
  const error = new Error(data?.error || `Upload failed (HTTP ${status}).`);
  error.status = status;
  error.retryable = RETRYABLE_STATUSES.has(status) || (status === 409 && Number.isInteger(data?.offset));
  return error;
}

function uploadRequest({ method, url, body, csrfToken, signal, onProgress = () => {}, createRequest, stallMs }) {
  return new Promise((resolve, reject) => {
    const request = createRequest();
    let stallTimer;
    let stalled = false;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        request.abort();
      }, stallMs);
    };
    const abort = () => request.abort();
    const done = (callback, value) => {
      clearTimeout(stallTimer);
      signal.removeEventListener('abort', abort);
      callback(value);
    };
    request.open(method, url);
    request.setRequestHeader('CSRF-Token', csrfToken);
    if (body !== undefined) {
      request.setRequestHeader('Content-Type', typeof body === 'string' ? 'application/json' : 'application/octet-stream');
    }
    request.upload.onprogress = (event) => {
      armStall();
      onProgress(event.loaded);
    };
    request.onload = () => {
      let data = null;
      try { data = JSON.parse(request.responseText); } catch { /* Proxy errors may be HTML. */ }
      done(resolve, { status: request.status, data });
    };
    request.onerror = () => done(reject, transferError('Connection lost.'));
    request.onabort = () => done(reject, stalled ? transferError('The connection stalled.') : cancelled());
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      done(reject, cancelled());
      return;
    }
    armStall();
    request.send(body ?? null);
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

const uploadQuery = ({ file, name, directory }) => ({
  directory, filename: name, size: file.size, lastModified: file.lastModified,
});

// Sends a file in chunks. After a failure the server reports how many bytes it already holds, and
// the transfer continues from there.
export async function uploadFile({ file, name, directory, csrfToken, signal, chunkBytes, onProgress = () => {},
  onRetry = () => {}, createRequest = () => new XMLHttpRequest(), stallMs = STALL_MS,
  retryDelays = RETRY_DELAYS_MS, wait = sleep }) {
  const call = (options) => uploadRequest({ csrfToken, signal, createRequest, stallMs, ...options });
  let failures = 0;
  for (;;) {
    try {
      const begin = await call({ method: 'POST', url: '/api/uploads',
        body: JSON.stringify(uploadQuery({ file, name, directory })) });
      if (begin.status !== 200 || !Number.isInteger(begin.data?.offset)) throw responseError(begin);
      const query = uploadQuery({ file, name, directory: begin.data.directory });
      let { offset } = begin.data;
      onProgress(offset);
      for (;;) {
        const start = offset;
        const chunk = await call({ method: 'PUT', url: `/api/uploads?${new URLSearchParams({ ...query, offset: start })}`,
          body: file.slice(start, Math.min(file.size, start + chunkBytes)),
          onProgress: (loaded) => onProgress(start + loaded) });
        if (chunk.status === 201 && typeof chunk.data?.path === 'string') return chunk.data;
        if (chunk.status !== 200 || !Number.isInteger(chunk.data?.offset)) throw responseError(chunk);
        offset = chunk.data.offset;
        failures = 0;
        onProgress(offset);
      }
    } catch (error) {
      if (error.name === 'AbortError' || !error.retryable) throw error;
      if (failures >= retryDelays.length) {
        throw Object.assign(new Error(`${error.message} Retry to resume.`), { status: error.status });
      }
      onRetry(retryDelays[failures], error);
      await wait(retryDelays[failures], signal);
      failures += 1;
    }
  }
}

// Removes the server's partial copy of a file that will not be resumed.
export function discardUpload({ file, name, directory, csrfToken, createRequest = () => new XMLHttpRequest() }) {
  return uploadRequest({ method: 'DELETE', url: `/api/uploads?${new URLSearchParams(uploadQuery({ file, name, directory }))}`,
    csrfToken, signal: new AbortController().signal, createRequest, stallMs: STALL_MS }).catch(() => {});
}

export class UploadQueue {
  constructor({ send, discard = () => {}, render = () => {}, onAuthExpired = () => {}, maxBytes = Infinity }) {
    this.send = send;
    this.discard = discard;
    this.maxBytes = maxBytes;
    this.render = render;
    this.onAuthExpired = onAuthExpired;
    this.items = [];
    this.running = false;
    this.controller = null;
  }

  add(files) {
    if (this.running) return;
    for (const file of files) {
      const tooLarge = file.size > this.maxBytes;
      this.items.push({ file, name: file.name, tooLarge, status: tooLarge ? 'error' : 'pending',
        message: tooLarge ? `File exceeds the ${formatBytes(this.maxBytes)} limit.` : 'Ready', loaded: 0 });
    }
    this.render();
  }

  // A removed file that started uploading leaves a partial on the server; discard it.
  remove(item) {
    if (this.running) return;
    this.items = this.items.filter((entry) => entry !== item);
    if (item.directory && item.status !== 'saved') this.discard(item);
    this.render();
  }

  cancel() { this.controller?.abort(); }

  async run(directory, items = this.items.filter((item) => item.status !== 'saved')) {
    if (this.running || !items.length) return;
    this.running = true;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.render();
    try {
      for (const item of items) {
        if (signal.aborted) {
          item.status = 'cancelled';
          item.message = 'Cancelled';
          continue;
        }
        if (item.tooLarge) continue;
        item.status = 'uploading';
        item.directory = directory;
        item.message = 'Uploading…';
        this.render();
        try {
          const result = await this.send({ file: item.file, name: item.name, directory, signal,
            onProgress: (loaded) => {
              item.loaded = loaded;
              item.message = loaded >= item.file.size ? 'Saving…' : 'Uploading…';
              this.render();
            },
            onRetry: (ms, error) => {
              item.message = `${error.message} Retrying in ${Math.round(ms / 1000)} s…`;
              this.render();
            } });
          item.status = 'saved';
          item.path = result.path;
          item.message = `Saved to ${result.path}`;
        } catch (error) {
          item.status = error.name === 'AbortError' ? 'cancelled' : 'error';
          item.message = error.name === 'AbortError' ? 'Cancelled. Retry to resume.' : error.message;
          if (error.status === 401) {
            this.cancel();
            this.onAuthExpired();
          }
        }
        this.render();
      }
    } finally {
      this.running = false;
      this.controller = null;
      this.render();
    }
  }
}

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

export function uploadableItems(items) {
  return items.filter((item) => item.status !== 'saved' && !item.tooLarge);
}

export function describeUploadStatus(item) {
  switch (item.status) {
    case 'uploading': {
      const percent = Math.min(100, Math.round(item.loaded / Math.max(1, item.file.size) * 100));
      return { label: percent >= 100 ? 'Saving' : `Uploading ${percent}%`, tone: 'running' };
    }
    case 'saved': return { label: 'Saved', tone: 'success' };
    case 'error':
      return { label: item.tooLarge ? 'Too large' : 'Failed', tone: 'error' };
    case 'cancelled': return { label: 'Cancelled', tone: 'idle' };
    default: return null;
  }
}

export function selectionSummary(items, destination, running = false) {
  const saved = items.filter((item) => item.status === 'saved').length;
  if (running) return `${saved} of ${items.length} saved. Uploading…`;
  const failed = items.filter((item) => item.status === 'error').length;
  const cancelled = items.filter((item) => item.status === 'cancelled').length;
  if (saved || failed || cancelled) {
    return `${saved} of ${items.length} saved.${failed ? ` ${failed} failed.` : ''}`
      + `${cancelled ? ` ${cancelled} cancelled.` : ''}`;
  }
  const bytes = items.reduce((total, item) => total + item.file.size, 0);
  const files = `${items.length} file${items.length === 1 ? '' : 's'} · ${formatBytes(bytes)}`;
  return destination ? `${files} → ${destination}` : files;
}

// A folder that loads faster than this shows no loading state, and the dialog opens with its list.
const LOADING_DELAY_MS = 150;
const OPEN_WAIT_MS = 200;

export function bindFileExplorer({
  document, apiRequest, getActiveSessionId, getCsrfToken, closeSidebar, isMobile, onAuthExpired, openViewer,
}) {
  const get = (id) => document.getElementById(id);
  const dialog = get('upload-dialog');
  const opener = get('upload-open');
  const progress = get('upload-progress');
  const picker = get('upload-files');
  const pathInput = get('upload-directory');
  const folders = get('upload-folders');
  const breadcrumbs = get('upload-breadcrumbs');
  const locationBar = get('upload-location');
  const editPath = get('upload-edit-path');
  const toggleSort = get('upload-toggle-sort');
  const toggleHidden = get('upload-toggle-hidden');
  const pathEditor = get('upload-path-editor');
  const filter = get('upload-folder-filter');
  const fileList = get('upload-file-list');
  const error = get('upload-error');
  const summary = get('upload-summary');
  const footer = get('upload-footer');
  const submit = get('upload-submit');
  const cancel = get('upload-cancel');
  const fields = get('upload-destination-fields');
  const choose = get('upload-choose');
  const downloadFolder = get('upload-download-folder');
  const workspace = document.querySelector('.terminal-workspace');
  let destination = null;
  let directories = [];
  let files = [];
  let browsing = false;
  // The current list stays on screen until the new one arrives or loading takes noticeably long.
  let loading = false;
  let browseSequence = 0;
  let editingPath = false;
  let configured = false;
  // Dotfiles are hidden and entries sort by name by default; both choices last until the page reloads.
  let showHidden = false;
  let sortBy = 'name';
  const setError = (message = '') => {
    error.textContent = message;
    error.hidden = !message;
  };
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
    if (!destination) {
      breadcrumbs.append(element('span', browsing ? 'Loading…' : 'No folder selected', 'upload-breadcrumb-placeholder'));
      return;
    }
    const segments = breadcrumbSegments(destination);
    segments.forEach((segment, index) => {
      // The root crumb is itself a slash, so the first folder follows it directly.
      if (index > 1) {
        const separator = element('span', '/', 'upload-breadcrumb-separator');
        separator.setAttribute('aria-hidden', 'true');
        breadcrumbs.append(separator);
      }
      if (index === segments.length - 1) {
        const current = element('span', segment.label, 'upload-breadcrumb-current');
        current.setAttribute('aria-current', 'location');
        breadcrumbs.append(current);
      } else {
        const crumb = button(segment.label, () => browse(segment.path, { focusFolders: true }), 'upload-breadcrumb');
        crumb.title = segment.path;
        breadcrumbs.append(crumb);
      }
    });
    breadcrumbs.scrollLeft = breadcrumbs.scrollWidth;
    markClippedBreadcrumbs();
  }

  function markClippedBreadcrumbs() {
    breadcrumbs.classList.toggle('upload-breadcrumbs-clipped', breadcrumbs.scrollLeft > 0);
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
    const target = `${destination.replace(/\/$/, '')}/${name}`;
    const entry = folderRow(name, target, 'folder', { modified });
    const download = element('a', '', 'icon-button');
    setArchiveLink(download, target);
    download.append(icon('download'));
    entry.append(download);
    return entry;
  }

  function parentEntry(parent) {
    const entry = folderRow('..', parent, 'corner-left-up');
    entry.firstElementChild.setAttribute('aria-label', 'Parent folder');
    return entry;
  }

  function renderFolderDownload() {
    if (destination) {
      setArchiveLink(downloadFolder, destination);
    } else {
      for (const name of ['href', 'download']) downloadFolder.removeAttribute(name);
      downloadFolder.setAttribute('aria-disabled', 'true');
    }
  }

  // The viewer steps through the files as listed. Tables open in a tab, because they can be edited.
  function fileEntry(file, index, listed) {
    const pathOf = ({ name }) => `${destination.replace(/\/$/, '')}/${name}`;
    const filePath = pathOf(file);
    const entry = element('div', '', 'files-entry');
    const link = element('a');
    link.href = fileOpenUrl(filePath);
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = filePath;
    const preview = filePreviewType(file.name);
    if (preview !== 'jsonl') {
      link.addEventListener('click', (event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        openViewer({ items: listed.map((entry) => ({ name: entry.name, path: pathOf(entry) })), index });
      });
    }
    fillRow(link, PREVIEW_ICONS[preview] ?? 'file', file.name, { size: file.size, modified: file.modified, opens: Boolean(preview) });
    const download = element('a', '', 'icon-button');
    download.href = fileContentUrl(filePath, { download: true });
    download.download = file.name;
    download.title = 'Download';
    download.setAttribute('aria-label', `Download ${file.name}`);
    download.append(icon('download'));
    entry.append(link, download);
    return entry;
  }

  function renderSortToggle() {
    const byTime = sortBy === 'modified';
    toggleSort.setAttribute('aria-pressed', String(byTime));
    toggleSort.title = byTime ? 'Sorted by newest first — click to sort by name' : 'Sort by newest first';
  }

  function renderHiddenToggle() {
    const hiddenCount = [...directories, ...files].filter(isHidden).length;
    const label = showHidden ? 'Hide hidden files'
      : hiddenCount ? `Show hidden files (${hiddenCount} here)` : 'Show hidden files';
    toggleHidden.setAttribute('aria-pressed', String(showHidden));
    toggleHidden.setAttribute('aria-label', label);
    toggleHidden.title = label;
  }

  function renderEntries() {
    const listedFolders = showHidden ? directories : directories.filter((folder) => !isHidden(folder));
    const listedFiles = showHidden ? files : files.filter((file) => !isHidden(file));
    const hiddenCount = directories.length + files.length - listedFolders.length - listedFiles.length;
    folders.replaceChildren();
    folders.setAttribute('aria-busy', String(browsing));
    renderSortToggle();
    renderHiddenToggle();
    renderFolderDownload();
    if (loading) {
      folders.append(element('p', 'Loading…', 'files-note'));
      return;
    }
    if (!destination) return;
    const parent = parentDirectory(destination);
    const visibleFolders = sortEntries(filterEntries(listedFolders, filter.value), sortBy);
    const visibleFiles = sortEntries(filterEntries(listedFiles, filter.value), sortBy);
    folders.append(...(parent ? [parentEntry(parent)] : []), ...visibleFolders.map(folderEntry), ...visibleFiles.map(fileEntry));
    if (!listedFolders.length && !listedFiles.length) {
      folders.append(element('p', hiddenCount
        ? `Only hidden items here (${hiddenCount}).` : 'This folder is empty.', 'files-note'));
    } else if (!visibleFolders.length && !visibleFiles.length) {
      folders.append(element('p', 'Nothing matches the filter.', 'files-note'));
    }
  }

  function renderFiles() {
    fileList.replaceChildren();
    for (const item of queue.items) {
      const row = element('li', '', 'upload-file');
      row.dataset.state = item.status;
      const main = element('div', '', 'upload-file-main');
      if (!queue.running && item.status !== 'saved') {
        const input = element('input');
        input.type = 'text';
        input.value = item.name;
        input.spellcheck = false;
        input.setAttribute('autocapitalize', 'none');
        input.setAttribute('aria-label', `Filename for ${item.file.name}`);
        input.addEventListener('input', () => { item.name = input.value; });
        main.append(input);
      } else {
        const name = element('span', item.name, 'upload-filename');
        name.title = item.name;
        main.append(name);
      }
      main.append(element('span', formatBytes(item.file.size), 'upload-size'));
      const status = describeUploadStatus(item);
      if (status) {
        const badge = element('span', status.label, 'status-badge');
        badge.dataset.tone = status.tone;
        main.append(badge);
      }
      if (!queue.running) {
        if (['error', 'cancelled'].includes(item.status) && !item.tooLarge) {
          const retry = button('Retry', () => upload([item]), 'button button-small');
          retry.disabled = !destination || browsing || editingPath;
          retry.setAttribute('aria-label', `Retry ${item.name}`);
          main.append(retry);
        }
        const action = item.status === 'saved' ? 'Dismiss' : 'Remove';
        const remove = button('', () => {
          queue.remove(item);
          (fileList.querySelector('input, button') || choose).focus({ preventScroll: true });
        }, 'icon-button icon-button-small');
        remove.setAttribute('aria-label', `${action} ${item.name}`);
        remove.title = action;
        remove.append(icon('x'));
        main.append(remove);
      }
      row.append(main);
      const message = item.status === 'saved' ? item.path
        : ['pending', 'uploading'].includes(item.status) ? '' : item.message;
      if (message) row.append(element('p', message, 'upload-file-message'));
      if (item.status === 'uploading') {
        const progress = element('progress');
        progress.max = Math.max(1, item.file.size);
        progress.value = item.loaded;
        progress.setAttribute('aria-label', `Uploading ${item.name}`);
        row.append(progress);
      }
      fileList.append(row);
    }
  }

  function render() {
    fields.disabled = queue.running;
    choose.disabled = queue.running;
    const uploadable = uploadableItems(queue.items).length;
    submit.disabled = queue.running || browsing || editingPath || !destination || !uploadable;
    submit.textContent = queue.running ? 'Uploading…'
      : uploadable ? `Upload ${uploadable} file${uploadable === 1 ? '' : 's'}` : 'Upload';
    cancel.hidden = !queue.running;
    const current = queue.items.find((item) => item.status === 'uploading');
    const percent = current ? Math.min(100, Math.round(current.loaded / Math.max(1, current.file.size) * 100)) : 0;
    progress.hidden = !queue.running;
    progress.textContent = `${percent}%`;
    opener.setAttribute('aria-label', queue.running ? `Files, uploading ${percent}%` : 'Files');
    // Without files there is nothing to upload, and the list gets the room.
    footer.hidden = !queue.items.length;
    summary.textContent = selectionSummary(queue.items, destination, queue.running);
    renderFiles();
  }

  let chunkBytes = 0;
  const queue = new UploadQueue({
    send: (options) => uploadFile({ ...options, chunkBytes, csrfToken: getCsrfToken() }),
    discard: (item) => discardUpload({ file: item.file, name: item.name, directory: item.directory,
      csrfToken: getCsrfToken() }),
    onAuthExpired,
    render,
  });

  async function browse(path = '', { sessionId, focusFolders = false, refresh = false } = {}) {
    const sequence = ++browseSequence;
    browsing = true;
    loading = false;
    setError();
    renderLocation();
    renderEntries();
    queue.render();
    const loadingTimer = setTimeout(() => {
      if (refresh || sequence !== browseSequence) return;
      loading = true;
      renderEntries();
    }, LOADING_DELAY_MS);
    let succeeded = false;
    try {
      const location = new URLSearchParams(sessionId ? { session: sessionId } : { path });
      const data = await apiRequest(`/api/files?${location}`);
      if (sequence !== browseSequence) return;
      destination = data.directory;
      directories = data.directories;
      files = data.files;
      filter.value = '';
      succeeded = true;
    } catch (failure) {
      if (sequence !== browseSequence) return;
      setError(failure.message);
    } finally {
      clearTimeout(loadingTimer);
      if (sequence === browseSequence) {
        browsing = false;
        loading = false;
        if (succeeded) editingPath = false;
        renderLocation();
        renderEntries();
        queue.render();
        if (succeeded && focusFolders) {
          (folders.querySelector('button') || editPath).focus({ preventScroll: true });
        }
      }
    }
  }

  async function upload(items) {
    const target = destination;
    await queue.run(target, items);
    // Show the saved files unless the user has moved to another folder meanwhile.
    if (destination === target && !browsing) browse(target, { refresh: true });
  }

  function setEditingPath(editing) {
    editingPath = editing;
    renderLocation();
    queue.render();
    if (editing) {
      pathInput.value = destination || '';
      pathInput.focus({ preventScroll: true });
      pathInput.select();
    } else {
      editPath.focus({ preventScroll: true });
    }
  }

  async function open(files = []) {
    if (!configured) return;
    closeSidebar();
    const loaded = dialog.open || queue.running ? null : browse('', { sessionId: getActiveSessionId() });
    queue.add(files);
    if (loaded) await Promise.race([loaded, new Promise((resolve) => { setTimeout(resolve, OPEN_WAIT_MS); })]);
    if (dialog.open) return;
    dialog.showModal();
    // The breadcrumbs can only scroll to the current folder once they are visible.
    renderLocation();
  }
  opener.addEventListener('click', () => open());
  get('upload-close').addEventListener('click', () => dialog.close());
  closeOnOutsideClick(dialog);
  dialog.addEventListener('close', () => {
    if (editingPath) {
      editingPath = false;
      renderLocation();
      queue.render();
    }
    (isMobile() ? get('sidebar-toggle') : opener).focus({ preventScroll: true });
  });
  choose.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    queue.add(picker.files);
    picker.value = '';
  });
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
  get('upload-path-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!queue.running && editingPath) browse(pathInput.value, { focusFolders: true });
  });
  submit.addEventListener('click', () => { if (destination && !editingPath) upload(); });
  cancel.addEventListener('click', () => queue.cancel());

  let dragDepth = 0;
  let dropzoneDepth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  workspace.addEventListener('dragenter', (event) => {
    if (!hasFiles(event) || !configured) return;
    event.preventDefault();
    dragDepth += 1;
    workspace.classList.add('upload-dragging');
  });
  workspace.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) workspace.classList.remove('upload-dragging');
  });
  choose.addEventListener('dragenter', (event) => {
    if (!hasFiles(event) || queue.running) return;
    dropzoneDepth += 1;
    choose.dataset.dragging = 'true';
  });
  choose.addEventListener('dragleave', () => {
    dropzoneDepth = Math.max(0, dropzoneDepth - 1);
    if (!dropzoneDepth) delete choose.dataset.dragging;
  });
  document.addEventListener('dragover', (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  document.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    dropzoneDepth = 0;
    workspace.classList.remove('upload-dragging');
    delete choose.dataset.dragging;
    if (!workspace.contains(event.target) && !dialog.contains(event.target)) return;
    if (queue.running) { open(); setError('Wait for the upload to finish before adding files.'); return; }
    const items = Array.from(event.dataTransfer.items || []);
    if (items.some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
      open();
      setError('Choose individual files. To upload a folder, ZIP it first.');
      return;
    }
    open(Array.from(event.dataTransfer.files));
  });
  window.addEventListener('pagehide', () => queue.cancel());
  window.addEventListener('beforeunload', () => queue.cancel());
  renderLocation();
  renderEntries();
  queue.render();
  return {
    enable(config) {
      queue.maxBytes = config.maxBytes;
      get('upload-limit').textContent = `up to ${formatBytes(config.maxBytes)} each`;
      chunkBytes = config.chunkBytes;
      configured = true;
      opener.disabled = false;
    },
    cancel() { queue.cancel(); },
  };
}
