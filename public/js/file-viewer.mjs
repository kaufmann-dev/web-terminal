import { closeOnOutsideClick } from './dialogs.mjs';
import { formatBytes, isHidden } from './file-explorer.mjs';
import { icon } from './icons.mjs';
import { fileContentUrl, fileKind, fileOpenUrl, filePathFromUrl } from './workspace-file-urls.mjs';

const MAX_TEXT_BYTES = 512 * 1024;
// A file that arrives faster than this replaces the previous one without a loading note.
const LOADING_DELAY_MS = 150;
const MIN_SWIPE_PX = 48;

export const fileName = (path) => path.slice(path.lastIndexOf('/') + 1);

// The files of a previews folder in the order in which they were added.
export function previewItems({ directory, files }) {
  return files.filter((file) => !isHidden(file))
    .sort((a, b) => a.modified - b.modified || a.name.localeCompare(b.name))
    .map(({ name }) => ({ name, path: `${directory}/${name}` }));
}

function failureMessage(status) {
  if (status === 400 || status === 404) return 'This file is unavailable. It may have been moved or deleted.';
  if (status === 403) return 'The server does not have permission to read this file.';
  return 'The file could not be opened. Try again.';
}

// Shows files of any type in one dialog and steps through a list of them.
export function createFileViewer({ document, onAuthExpired }) {
  const window = document.defaultView;
  const get = (id) => document.getElementById(id);
  const dialog = get('viewer-dialog');
  const title = get('viewer-title');
  const stage = get('viewer-stage');
  const footer = get('viewer-footer');
  const position = get('viewer-position');
  const previous = get('viewer-previous');
  const next = get('viewer-next');
  const sourceToggle = get('viewer-source');
  const download = get('viewer-download');
  const openLink = get('viewer-open');
  let items = [];
  let index = 0;
  // Differs from the item's path after a link inside a Markdown file was followed.
  let path = '';
  let showSource = false;
  let request = null;

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  function place(kind, ...content) {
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
    const button = element('button', 'viewer-image');
    button.type = 'button';
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', `Actual size of ${fileName(path)}`);
    const image = element('img');
    image.alt = fileName(path);
    image.addEventListener('error', () => {
      if (button.isConnected) placeDownload('Your browser cannot show this image.');
    });
    image.src = fileContentUrl(path);
    button.append(image);
    button.addEventListener('click', () => {
      const zoomed = button.getAttribute('aria-pressed') === 'true';
      if (!zoomed && image.naturalWidth <= image.clientWidth) return;
      button.setAttribute('aria-pressed', String(!zoomed));
    });
    place('image', button);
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
    media.src = fileContentUrl(path);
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
        renderHeader();
      });
    }
    frame.src = kind === 'pdf' ? fileContentUrl(path) : fileOpenUrl(path);
    place('frame', frame);
  }

  function placeText(bytes, size) {
    const text = element('pre', 'code-block', new TextDecoder().decode(bytes, { stream: true }));
    text.tabIndex = 0;
    const cut = size > bytes.byteLength;
    place('text', ...(cut ? [element('p', 'viewer-note', `Only the first 512 KiB of ${formatBytes(size)} are shown.`)] : []), text);
  }

  function renderHeader() {
    const kind = fileKind(path);
    title.textContent = fileName(path);
    title.title = path;
    sourceToggle.hidden = kind !== 'markdown' && kind !== 'html';
    sourceToggle.setAttribute('aria-pressed', String(showSource));
    download.href = fileContentUrl(path, { download: true });
    download.download = fileName(path);
    openLink.href = showSource ? fileContentUrl(path) : fileOpenUrl(path);
  }

  // Asks for the start of the file first: that tells whether it is still there, its size, and its type.
  async function load() {
    request?.abort();
    const current = new AbortController();
    request = current;
    const stale = () => request !== current;
    const kind = showSource ? null : fileKind(path);
    renderHeader();
    const loadingTimer = setTimeout(() => placeNote('Loading…'), LOADING_DELAY_MS);
    let response;
    let bytes;
    try {
      response = await fetch(fileContentUrl(path), {
        headers: { Range: `bytes=0-${kind ? 0 : MAX_TEXT_BYTES - 1}` },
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
    if (response.status === 401) {
      onAuthExpired();
    } else if (response.status === 416) {
      placeNote('This file is empty.');
    } else if (!response.ok) {
      placeNote(failureMessage(response.status));
    } else {
      const size = Number(response.headers.get('content-range')?.split('/')[1]) || 0;
      if (bytes) placeText(bytes, size);
      else if (kind === 'image') placeImage();
      else if (kind === 'video' || kind === 'audio') placeMedia(kind);
      else if (kind === 'markdown' || kind === 'html') placeFrame(kind);
      else if (kind === 'jsonl') {
        placeCard('Tables open in a tab of their own, where you can edit them.',
          { label: 'Open table', url: fileOpenUrl(path), newTab: true });
      } else if (kind === 'pdf' && window.matchMedia('(hover: hover) and (pointer: fine)').matches) placeFrame(kind);
      else if (kind === 'pdf') {
        placeCard(`PDF · ${formatBytes(size)}`, { label: 'Open', url: fileContentUrl(path), newTab: true });
      } else {
        current.abort();
        placeDownload(`This file cannot be shown here · ${formatBytes(size)}`);
      }
    }
  }

  function show(target) {
    index = target;
    path = items[index].path;
    showSource = false;
    footer.hidden = items.length < 2;
    position.textContent = `${index + 1} of ${items.length}`;
    // Not `disabled`, which would drop the keyboard focus at either end.
    previous.setAttribute('aria-disabled', String(index === 0));
    next.setAttribute('aria-disabled', String(index === items.length - 1));
    return load();
  }

  function step(offset) {
    if (items[index + offset]) show(index + offset);
  }

  const isZoomed = () => Boolean(stage.querySelector('.viewer-image[aria-pressed="true"]'));

  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  sourceToggle.addEventListener('click', () => {
    showSource = !showSource;
    load();
  });
  get('viewer-close').addEventListener('click', () => dialog.close());
  closeOnOutsideClick(dialog);
  dialog.addEventListener('keydown', (event) => {
    const offset = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!offset || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
      || event.target.closest('audio, video') || isZoomed()) return;
    event.preventDefault();
    step(offset);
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
    // Stops playback and scripts.
    stage.replaceChildren();
  });

  return {
    open(options) {
      items = options.items;
      stage.replaceChildren();
      show(options.index);
      if (!dialog.open) dialog.showModal();
    },
  };
}
