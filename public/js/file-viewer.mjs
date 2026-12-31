import { checkWhileOpen, closeOnOutsideClick } from './dialogs.mjs';
import { formatBytes, isHidden } from './folder-browser.mjs';
import { icon, PREVIEW_ICONS } from './icons.mjs';
import { createImageView } from './image-view.mjs';
import { createModelView } from './model-view.mjs';
import { createPdfView } from './pdf-view.mjs';
import { fileContentUrl, fileEditUrl, fileKind, fileOpenUrl, filePathFromUrl, filePreviewType } from './workspace-file-urls.mjs';

const MAX_TEXT_BYTES = 512 * 1024;
// A file that arrives faster than this replaces the previous one without a loading note.
const LOADING_DELAY_MS = 150;
const CHECK_TIMEOUT_MS = 30_000;
// This close to its end, a text follows the lines that are added to it.
const FOLLOW_PX = 24;
const MIN_SWIPE_PX = 48;
const PAN_STEP_PX = 80;
const MODEL_FAILURES = {
  damaged: 'This STL file is damaged.',
  empty: 'This STL file contains no model.',
  interrupted: 'The connection was lost while this model was loading.',
  unsupported: 'Your browser cannot show 3D models.',
};
// Thumbnails are the files themselves, so larger images get an icon.
const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;

export const fileName = (path) => path.slice(path.lastIndexOf('/') + 1);

// The files of a previews folder in the order in which they were added.
export function previewItems({ directory, files }) {
  return files.filter((file) => !isHidden(file))
    .sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name))
    .map(({ name, size, version }) => ({ name, size, version, path: `${directory}/${name}` }));
}

// The server's answers for a file that is missing or may not be read. Others come from a server that is restarting.
const isUnavailable = (status) => status === 400 || status === 403;

function failureMessage(status) {
  if (status === 400 || status === 404) return 'This file is unavailable. It may have been moved or deleted.';
  if (status === 403) return 'The server does not have permission to read this file.';
  return 'The file could not be opened. Try again.';
}

// Shows files of any type in one dialog and steps through a list of them.
export function createFileViewer({
  document, onAuthExpired, imageView = createImageView, pdfView = createPdfView, modelView = createModelView,
  watch = checkWhileOpen,
}) {
  const window = document.defaultView;
  const get = (id) => document.getElementById(id);
  const dialog = get('viewer-dialog');
  const title = get('viewer-title');
  const list = get('viewer-list');
  const stage = get('viewer-stage');
  const footer = get('viewer-footer');
  const position = get('viewer-position');
  const previous = get('viewer-previous');
  const next = get('viewer-next');
  const sourceToggle = get('viewer-source');
  const download = get('viewer-download');
  const openLink = get('viewer-open');
  const editLink = get('viewer-edit');
  const changed = get('viewer-changed');
  const changedText = get('viewer-changed-text');
  const reload = get('viewer-reload');
  const zoom = {
    tools: get('viewer-zoom'), zoomOut: get('viewer-zoom-out'), level: get('viewer-zoom-level'), zoomIn: get('viewer-zoom-in'),
  };
  let items = [];
  let index = 0;
  // Asks for the items again, if they come from a folder.
  let listItems = null;
  // The rows of the list by the item they show, so that unchanged ones stay when the list changes.
  let rows = new Map();
  // Differs from the item's path after a link inside a Markdown file was followed.
  let path = '';
  let showSource = false;
  let request = null;
  let loaded = false;
  // The version of the file on the stage: null if the file was unavailable, undefined if it is not known.
  let version;
  let text = null;
  let image = null;
  let pdf = null;
  let model = null;

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  function clearStage() {
    text = null;
    image?.destroy();
    image = null;
    zoom.tools.hidden = true;
    pdf?.destroy();
    pdf = null;
    model?.destroy();
    model = null;
    // Stops playback and scripts.
    stage.replaceChildren();
  }

  function place(kind, ...content) {
    clearStage();
    stage.dataset.kind = kind;
    stage.scrollTop = 0;
    stage.scrollLeft = 0;
    stage.replaceChildren(...content);
  }

  const placeNote = (text) => place('note', element('p', 'viewer-note', text));

  // Stands in for a file that the viewer cannot show itself.
  function placeCard(message, { label, url, newTab = false }) {
    const card = element('div', 'viewer-card');
    const action = element('a', 'button button-primary', label);
    action.href = url;
    if (newTab) {
      action.target = '_blank';
      action.rel = 'noopener';
    } else {
      action.download = fileName(path);
    }
    card.append(icon('file'), element('p', '', message), action);
    place('card', card);
  }

  const placeDownload = (message) => placeCard(message,
    { label: 'Download', url: fileContentUrl(path, { download: true }) });

  function placeImage() {
    const view = imageView({
      document, stage, controls: zoom, url: fileContentUrl(path, { version }), name: fileName(path),
      onError: () => placeDownload('Your browser cannot show this image.'),
    });
    place('image', view.element);
    image = view;
    zoom.tools.hidden = false;
  }

  function placeMedia(kind) {
    const media = element(kind);
    media.controls = true;
    media.preload = 'metadata';
    if (kind === 'video') media.playsInline = true;
    media.setAttribute('aria-label', fileName(path));
    media.addEventListener('error', () => {
      if (media.isConnected) placeDownload(`Your browser cannot play this ${kind === 'video' ? 'video' : 'audio file'}.`);
    });
    // iOS shows no picture before playback unless the address names a position.
    media.src = fileContentUrl(path, { version }) + (kind === 'video' ? '#t=0.001' : '');
    place(kind, media);
  }

  // A new frame for every file keeps stepping out of the browser's history.
  function placeFrame(kind) {
    const frame = element('iframe');
    frame.title = fileName(path);
    // The server sends the same restriction with the file.
    if (kind === 'html') frame.setAttribute('sandbox', 'allow-scripts allow-forms');
    if (kind === 'markdown') {
      frame.addEventListener('load', () => {
        let linked;
        try {
          linked = filePathFromUrl(frame.contentWindow.location.href, window.location.origin);
        } catch { /* The frame shows a browser error page. */ }
        if (!linked || linked === path || !frame.isConnected) return;
        path = linked;
        frame.title = fileName(path);
        version = undefined;
        renderChanged();
        renderHeader();
      });
    }
    frame.src = fileOpenUrl(path);
    // The app's own pages continue the dialog; HTML files bring their own background.
    place(kind === 'html' ? 'frame' : 'page', frame);
  }

  function placePdf() {
    const view = pdfView({ document, url: fileContentUrl(path), name: fileName(path) });
    place('page', view.element);
    pdf = view;
    view.loaded.catch((error) => {
      if (pdf !== view) return;
      if (error.name === 'PasswordException') {
        placeCard('This PDF is protected with a password.', { label: 'Open in new tab', url: fileContentUrl(path), newTab: true });
      } else {
        placeDownload('This PDF could not be shown.');
      }
    });
  }

  function placeModel() {
    const view = modelView({ document, url: fileContentUrl(path), name: fileName(path) });
    place('model', view.element);
    model = view;
    view.loaded.catch(({ code }) => {
      if (model === view) placeDownload(MODEL_FAILURES[code] ?? 'This model could not be shown.');
    });
  }

  const cutNote = (size) => `Only the first 512 KiB of ${formatBytes(size)} are shown.`;

  function placeText(bytes, size) {
    const content = new TextDecoder().decode(bytes, { stream: true });
    const node = element('pre', 'code-block viewer-text', content);
    node.tabIndex = 0;
    const note = size > bytes.byteLength ? element('p', 'viewer-note', cutNote(size)) : null;
    place('page', ...(note ? [note] : []), node);
    text = { node, content, note };
  }

  // Added text leaves the rest alone, and with it a selection. A reader at the end of the text stays there.
  function updateText(bytes, size) {
    const content = new TextDecoder().decode(bytes, { stream: true });
    const { node } = text;
    const { scrollTop } = node;
    const added = content.startsWith(text.content);
    const follow = added && node.scrollHeight - node.clientHeight - scrollTop <= FOLLOW_PX;
    if (!added) node.textContent = content;
    else if (content.length > text.content.length) node.append(content.slice(text.content.length));
    text.content = content;
    const cut = size > bytes.byteLength;
    if (cut && !text.note) {
      text.note = element('p', 'viewer-note');
      node.before(text.note);
    }
    if (text.note) {
      text.note.textContent = cut ? cutNote(size) : '';
      text.note.hidden = !cut;
    }
    node.scrollTop = follow ? node.scrollHeight : scrollTop;
  }

  function renderChanged(message = '', { canReload = false } = {}) {
    changedText.textContent = message;
    reload.hidden = !canReload;
    changed.hidden = !message;
  }

  function renderHeader() {
    const kind = fileKind(path);
    title.textContent = fileName(path);
    title.title = path;
    sourceToggle.hidden = !filePreviewType(path);
    sourceToggle.setAttribute('aria-pressed', String(showSource));
    download.href = fileContentUrl(path, { download: true });
    download.download = fileName(path);
    const openUrl = showSource ? fileContentUrl(path) : fileOpenUrl(path);
    openLink.href = openUrl;
    // Files are changed only in a tab.
    const editUrl = showSource ? null : fileEditUrl(path);
    editLink.hidden = !editUrl;
    if (editUrl) editLink.href = editUrl;
    // A table is changed on the page that shows it, so one link is enough. A tab would only download a model.
    openLink.hidden = editUrl === openUrl || kind === 'model';
  }

  // Asks for the start of the file first: that tells whether it is still there, its size, and its type. With `update` the
  // shown text stays until the new one takes its place.
  async function load({ update = false } = {}) {
    request?.abort();
    loaded = false;
    const current = new AbortController();
    request = current;
    const stale = () => request !== current;
    const kind = showSource ? null : fileKind(path);
    renderHeader();
    if (!update) renderChanged();
    const loadingTimer = update ? null : setTimeout(() => placeNote('Loading…'), LOADING_DELAY_MS);
    let response;
    let bytes;
    try {
      response = await fetch(fileContentUrl(path), {
        headers: { Range: `bytes=0-${kind ? 0 : MAX_TEXT_BYTES - 1}` },
        // A kept first byte would make browsers ask for the rest as a part, which proxies do not compress.
        cache: kind || update ? 'no-store' : 'default',
        signal: current.signal,
      });
      if (!kind && response.ok && response.headers.get('content-type')?.startsWith('text/plain')) {
        bytes = await response.arrayBuffer();
      }
    } catch {
      response = { status: 0, ok: false };
    }
    clearTimeout(loadingTimer);
    if (stale()) return;
    loaded = true;
    // The next check tries again.
    if (update && !response.ok && ![401, 416].includes(response.status)) return;
    version = isUnavailable(response.status) ? null : response.headers?.get('X-File-Version') ?? undefined;
    renderChanged();
    if (response.status === 401) {
      onAuthExpired();
    } else if (response.status === 416) {
      placeNote('This file is empty.');
    } else if (!response.ok) {
      placeNote(failureMessage(response.status));
    } else {
      const size = Number(response.headers.get('content-range')?.split('/')[1]) || 0;
      if (bytes && update && text) updateText(bytes, size);
      else if (bytes) placeText(bytes, size);
      else if (kind === 'image') placeImage();
      else if (kind === 'video' || kind === 'audio') placeMedia(kind);
      else if (kind && filePreviewType(path)) placeFrame(kind);
      else if (kind === 'pdf') placePdf();
      else if (kind === 'model') placeModel();
      else {
        current.abort();
        placeDownload(`This file cannot be shown here · ${formatBytes(size)}`);
      }
    }
  }

  // Text that has changed is replaced at once. Reloading anything else would lose the zoom, the page, or the position
  // in a video, so that is left to the user.
  async function checkFile() {
    if (!loaded) return;
    const current = request;
    const checked = path;
    const empty = stage.dataset.kind === 'note';
    // The table looks for changes itself.
    if (!empty && !showSource && fileKind(path) === 'jsonl') return;
    let response;
    try {
      response = await fetch(fileContentUrl(path),
        { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    } catch {
      return;
    }
    if (request !== current || path !== checked) return;
    if (response.status === 401) {
      onAuthExpired();
      return;
    }
    const unavailable = isUnavailable(response.status);
    const found = response.headers.get('X-File-Version');
    if (!found && !unavailable) return;
    if (empty) {
      if (found !== version) await load();
    } else if (unavailable) {
      renderChanged('This file is no longer available.');
    } else {
      version ??= found;
      if (found === version) renderChanged();
      else if (text) await load({ update: true });
      else renderChanged('This file has changed.', { canReload: true });
    }
  }

  async function checkItems() {
    const source = listItems;
    if (!source) return;
    const listed = await source().catch(() => null);
    // A row that is replaced while it is pressed would miss its click.
    if (!listed || listItems !== source || list.matches(':active')) return;
    const open = items[index];
    let position = listed.findIndex((item) => item.path === open.path);
    if (position === -1) {
      // The open file stays in the list until another one is opened.
      position = Math.min(index, listed.length);
      listed.splice(position, 0, open);
    }
    if (JSON.stringify(listed) === JSON.stringify(items)) return;
    const focused = items[[...list.children].indexOf(document.activeElement)]?.path;
    const { scrollTop } = list;
    items = listed;
    index = position;
    renderList();
    renderPosition();
    list.scrollTop = scrollTop;
    if (focused) {
      const target = items.findIndex((item) => item.path === focused);
      list.children[target === -1 ? index : target]?.focus({ preventScroll: true });
    }
  }

  const startChecking = watch(document, dialog, async () => {
    await checkItems();
    await checkFile();
  });

  function renderPosition() {
    footer.hidden = items.length < 2;
    position.textContent = `${index + 1} of ${items.length}`;
    // Not `disabled`, which would drop the keyboard focus at either end.
    previous.setAttribute('aria-disabled', String(index === 0));
    next.setAttribute('aria-disabled', String(index === items.length - 1));
    [...list.children].forEach((row, target) => {
      if (target === index) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    });
  }

  function show(target) {
    index = target;
    path = items[index].path;
    showSource = false;
    renderPosition();
    list.children[index]?.scrollIntoView({ block: 'nearest' });
    return load();
  }

  function thumbnail({ name, size }, url) {
    const frame = element('span', 'viewer-thumbnail');
    const placeholder = () => frame.replaceChildren(icon(PREVIEW_ICONS[fileKind(name)] ?? 'file'));
    if (fileKind(name) !== 'image' || size > MAX_THUMBNAIL_BYTES) {
      placeholder();
      return frame;
    }
    const image = element('img');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.addEventListener('error', placeholder);
    image.src = url;
    frame.append(image);
    return frame;
  }

  // Lists all files next to the open one. Phones have no room for it and hide it.
  function renderList() {
    list.hidden = items.length < 2;
    const previousRows = rows;
    rows = new Map(list.hidden ? [] : items.map((item) => {
      const key = JSON.stringify(item);
      return [key, previousRows.get(key) ?? listRow(item)];
    }));
    list.replaceChildren(...rows.values());
  }

  function listRow(item) {
    const row = element('button', 'viewer-row');
    row.type = 'button';
    row.title = item.name;
    row.append(thumbnail(item, fileContentUrl(item.path, { version: item.version })),
      element('span', 'viewer-row-name', item.name));
    row.addEventListener('click', () => show(items.findIndex(({ path: target }) => target === item.path)));
    return row;
  }

  function step(offset) {
    if (items[index + offset]) show(index + offset);
  }

  const isZoomed = () => Boolean(image?.isZoomed() || pdf?.isWide());

  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  sourceToggle.addEventListener('click', () => {
    showSource = !showSource;
    load();
  });
  reload.addEventListener('click', () => {
    // The button disappears, and the arrow keys need the focus in the dialog.
    get('viewer-close').focus({ preventScroll: true });
    load();
  });
  get('viewer-close').addEventListener('click', () => dialog.close());
  closeOnOutsideClick(dialog);
  dialog.addEventListener('keydown', (event) => {
    const inList = list.contains(event.target);
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.target.closest('audio, video, input')) return;
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (direction && !inList && image?.isZoomed()) {
      event.preventDefault();
      stage.scrollBy(direction[0] * PAN_STEP_PX, direction[1] * PAN_STEP_PX);
      return;
    }
    const offset = direction && (direction[0] || (inList && direction[1]));
    if (!offset || (!inList && isZoomed())) return;
    event.preventDefault();
    step(offset);
    if (inList) list.children[index].focus();
  });

  let swipe = null;
  stage.addEventListener('pointerdown', (event) => {
    const swipeable = event.pointerType === 'touch' && event.isPrimary && !isZoomed()
      && ['image', 'card'].includes(stage.dataset.kind) && (window.visualViewport?.scale ?? 1) <= 1;
    swipe = swipeable ? { x: event.clientX, y: event.clientY } : null;
  });
  stage.addEventListener('pointercancel', () => { swipe = null; });
  stage.addEventListener('pointerup', (event) => {
    if (!swipe || !event.isPrimary) return;
    const x = event.clientX - swipe.x;
    const y = event.clientY - swipe.y;
    swipe = null;
    if (Math.abs(x) >= MIN_SWIPE_PX && Math.abs(x) > 2 * Math.abs(y)) step(x < 0 ? 1 : -1);
  });

  dialog.addEventListener('close', () => {
    request?.abort();
    request = null;
    loaded = false;
    listItems = null;
    clearStage();
    rows.clear();
    list.replaceChildren();
  });

  return {
    open(options) {
      items = options.items;
      listItems = options.listItems ?? null;
      clearStage();
      renderList();
      if (!dialog.open) dialog.showModal();
      show(options.index);
      startChecking();
    },
  };
}
