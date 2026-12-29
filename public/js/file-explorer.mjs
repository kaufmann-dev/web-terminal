import { closeOnOutsideClick } from './dialogs.mjs';
import { createFolderBrowser, formatBytes, settledSoon } from './folder-browser.mjs';
import { icon } from './icons.mjs';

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

export function bindFileExplorer({
  document, apiRequest, getActiveSessionId, getCsrfToken, closeSidebar, isMobile, onAuthExpired, openViewer,
}) {
  const get = (id) => document.getElementById(id);
  const dialog = get('upload-dialog');
  const opener = get('upload-open');
  const progress = get('upload-progress');
  const picker = get('upload-files');
  const fileList = get('upload-file-list');
  const error = get('upload-error');
  const summary = get('upload-summary');
  const footer = get('upload-footer');
  const submit = get('upload-submit');
  const cancel = get('upload-cancel');
  const choose = get('upload-choose');
  const workspace = document.querySelector('.terminal-workspace');
  let configured = false;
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

  const browser = createFolderBrowser({
    document, slot: get('upload-browser'), apiRequest, setError, openFiles: openViewer, onChange: () => queue.render(),
  });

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
          retry.disabled = !browser.settled;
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
    browser.setDisabled(queue.running);
    choose.disabled = queue.running;
    const uploadable = uploadableItems(queue.items).length;
    submit.disabled = queue.running || !browser.settled || !uploadable;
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
    summary.textContent = selectionSummary(queue.items, browser.directory, queue.running);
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

  async function upload(items) {
    const target = browser.directory;
    await queue.run(target, items);
    // Show the saved files unless the user has moved to another folder meanwhile.
    if (browser.directory === target && !browser.browsing) browser.browse(target, { refresh: true });
  }

  async function open(files = []) {
    if (!configured) return;
    closeSidebar();
    const loaded = dialog.open || queue.running ? null : browser.browse('', { sessionId: getActiveSessionId() });
    queue.add(files);
    if (loaded) await settledSoon(loaded);
    if (dialog.open) return;
    dialog.showModal();
    browser.shown();
  }
  opener.addEventListener('click', () => open());
  get('upload-close').addEventListener('click', () => dialog.close());
  closeOnOutsideClick(dialog);
  dialog.addEventListener('close', () => {
    browser.stopEditingPath();
    (isMobile() ? get('sidebar-toggle') : opener).focus({ preventScroll: true });
  });
  choose.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    queue.add(picker.files);
    picker.value = '';
  });
  submit.addEventListener('click', () => { if (browser.settled) upload(); });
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
