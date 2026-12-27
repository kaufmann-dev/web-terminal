import { icon } from './icons.mjs';

const VENDOR = '/vendor/pdfjs';
// Fits the page to the width, but does not enlarge it beyond comfortable reading.
const FITTED = 'auto';
const REDRAW_DELAY_MS = 300;

let library = null;

// PDF.js is large, so it loads with the first PDF. Its viewer expects the core library as a global.
function loadLibrary(document) {
  library ??= (async () => {
    const styles = document.createElement('link');
    styles.rel = 'stylesheet';
    styles.href = `${VENDOR}/pdf_viewer.css`;
    const styled = new Promise((resolve, reject) => {
      styles.addEventListener('load', resolve);
      styles.addEventListener('error', () => reject(new Error('The styles did not load.')));
    });
    // The app's own stylesheet comes later and so wins.
    document.head.prepend(styles);
    const core = await import(`${VENDOR}/pdf.mjs`);
    globalThis.pdfjsLib = core;
    core.GlobalWorkerOptions.workerSrc = `${VENDOR}/pdf.worker.mjs`;
    const [components] = await Promise.all([import(`${VENDOR}/pdf_viewer.mjs`), styled]);
    return { core, components };
  })().catch((error) => {
    library = null;
    throw error;
  });
  return library;
}

// All pages of a PDF below each other, with search and zoom. `loaded` rejects if it cannot be shown, and
// `destroy` stops its worker.
export function createPdfView({ document, url, name }) {
  const window = document.defaultView;
  const closed = new AbortController();
  const { signal } = closed;
  let task = null;
  let viewer = null;
  let bus = null;

  const element = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  };
  const iconButton = (iconName, label, title, onClick) => {
    const button = element('button', 'icon-button', icon(iconName));
    button.type = 'button';
    button.disabled = true;
    button.title = title;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return button;
  };

  const search = element('input');
  Object.assign(search, {
    type: 'search', placeholder: 'Search', title: 'Search in this PDF (Ctrl+K)', autocomplete: 'off',
    autocapitalize: 'none', spellcheck: false, disabled: true,
  });
  search.setAttribute('aria-label', 'Search in this PDF');
  const status = element('span', 'pdf-status', 'Loading…');
  status.setAttribute('role', 'status');
  const find = (options) => bus.dispatch('find', {
    query: search.value, caseSensitive: false, entireWord: false, highlightAll: true, matchDiacritics: false,
    findPrevious: false, type: '', ...options,
  });
  const previousMatch = iconButton('chevron-up', 'Previous match', 'Previous match (Shift+Enter)',
    () => find({ type: 'again', findPrevious: true }));
  const nextMatch = iconButton('chevron-down', 'Next match', 'Next match (Enter)', () => find({ type: 'again' }));
  const zoomOut = iconButton('minus', 'Zoom out', 'Zoom out', () => viewer.decreaseScale());
  const zoomIn = iconButton('plus', 'Zoom in', 'Zoom in', () => viewer.increaseScale());
  const zoomReset = element('button', 'button pdf-zoom', '100%');
  Object.assign(zoomReset, { type: 'button', title: 'Fit to width', disabled: true });
  zoomReset.addEventListener('click', () => { viewer.currentScaleValue = FITTED; });

  const pages = element('div', 'pdfViewer');
  const scroll = element('div', 'pdf-scroll', pages);
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', `Pages of ${name}`);
  const root = element('div', 'pdf-view',
    element('div', 'pdf-tools',
      element('label', 'search-field', icon('search'), search), status, previousMatch, nextMatch,
      element('div', 'pdf-zoom-tools', zoomOut, zoomReset, zoomIn)),
    element('div', 'pdf-pages', scroll));

  // Shows the matches while something is searched, and the page otherwise.
  function renderStatus({ current = 0, total = 0 } = {}, pending = false) {
    const searching = Boolean(search.value);
    previousMatch.hidden = !searching;
    nextMatch.hidden = !searching;
    previousMatch.disabled = !total;
    nextMatch.disabled = !total;
    if (!searching) status.textContent = `Page ${viewer.currentPageNumber} of ${viewer.pagesCount}`;
    else if (total) status.textContent = `${current} of ${total}`;
    else status.textContent = pending ? 'Searching…' : 'No matches';
  }

  function bindControls(core, components) {
    bus.on('pagesinit', () => {
      viewer.currentScaleValue = FITTED;
      for (const control of [search, zoomOut, zoomReset, zoomIn]) control.disabled = false;
      renderStatus();
    });
    bus.on('pagechanging', () => { if (!search.value) renderStatus(); });
    bus.on('scalechanging', ({ scale }) => { zoomReset.textContent = `${Math.round(scale * 100)}%`; });
    bus.on('updatefindmatchescount', ({ matchesCount }) => renderStatus(matchesCount, true));
    bus.on('updatefindcontrolstate', ({ state, matchesCount }) =>
      renderStatus(matchesCount, state === components.FindState.PENDING));
    search.addEventListener('input', () => {
      if (search.value) {
        find();
      } else {
        bus.dispatch('findbarclose', {});
        renderStatus();
      }
    });
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || !search.value) return;
      event.preventDefault();
      find({ type: 'again', findPrevious: event.shiftKey });
    });

    const zoomAt = (scaleFactor, x, y) => {
      const { left, top } = scroll.getBoundingClientRect();
      viewer.updateScale({ scaleFactor, origin: [x - left, y - top], drawingDelay: REDRAW_DELAY_MS });
    };
    // Browsers report pinching on a trackpad as a wheel with Ctrl. Without this they would zoom the whole app.
    scroll.addEventListener('wheel', (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      // A trackpad sends many small steps. One notch of a mouse wheel is large and zooms by about a fifth.
      const pixels = event.deltaMode === 0 ? event.deltaY : event.deltaY * 30;
      zoomAt(Math.exp(-Math.max(-20, Math.min(20, pixels)) / 100), event.clientX, event.clientY);
    }, { passive: false, signal });
    new core.TouchManager({
      container: scroll,
      onPinching: ([x, y], before, distance) => zoomAt(distance / before, x, y),
      signal,
    });

    let width = scroll.clientWidth;
    const resized = new window.ResizeObserver(() => {
      if (scroll.clientWidth === width || !viewer.pagesCount) return;
      width = scroll.clientWidth;
      if (viewer.currentScaleValue === FITTED) viewer.currentScaleValue = FITTED;
      viewer.update();
    });
    resized.observe(scroll);
    signal.addEventListener('abort', () => resized.disconnect());
  }

  async function load() {
    const { core, components } = await loadLibrary(document);
    signal.throwIfAborted();
    task = core.getDocument({
      url,
      cMapUrl: `${VENDOR}/cmaps/`,
      iccUrl: `${VENDOR}/iccs/`,
      standardFontDataUrl: `${VENDOR}/standard_fonts/`,
      wasmUrl: `${VENDOR}/wasm/`,
    });
    const pdf = await task.promise;
    signal.throwIfAborted();
    bus = new components.EventBus();
    const linkService = new components.PDFLinkService({
      eventBus: bus, externalLinkTarget: components.LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer',
    });
    viewer = new components.PDFViewer({
      container: scroll,
      viewer: pages,
      eventBus: bus,
      linkService,
      findController: new components.PDFFindController({ eventBus: bus, linkService }),
      // Forms are shown as they are saved: what someone typed here would be lost.
      annotationMode: core.AnnotationMode.ENABLE,
      annotationEditorMode: core.AnnotationEditorType.DISABLE,
      imageResourcesPath: `${VENDOR}/images/`,
      // Phones have no room for a margin beside the page.
      removePageBorders: window.innerWidth <= 720,
    });
    linkService.setViewer(viewer);
    bindControls(core, components);
    viewer.setDocument(pdf);
    linkService.setDocument(pdf);
  }

  previousMatch.hidden = true;
  nextMatch.hidden = true;
  return {
    element: root,
    loaded: load(),
    // The arrow keys scroll a page that is wider than the view.
    isWide: () => scroll.scrollWidth > scroll.clientWidth,
    destroy() {
      closed.abort();
      viewer?.setDocument(null);
      task?.destroy();
    },
  };
}
