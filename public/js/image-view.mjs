const MAX_SCALE = 10;
const BUTTON_STEP = 1.25;

// Browsers report pinching on a trackpad as a wheel with Ctrl. Without this they would zoom the whole app.
export function bindWheelZoom(target, zoomAt, signal) {
  target.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    // A trackpad sends many small steps. One notch of a mouse wheel is large and zooms by about a fifth.
    const pixels = event.deltaMode === 0 ? event.deltaY : event.deltaY * 30;
    zoomAt(Math.exp(-Math.max(-20, Math.min(20, pixels)) / 100), event.clientX, event.clientY);
  }, { passive: false, signal });
}

// The scale after zooming by a factor, or null when the whole image fits again.
export function zoomedScale(scale, factor, fitted) {
  const next = Math.min(MAX_SCALE, scale * factor);
  return next <= fitted * 1.001 ? null : next;
}

// An image that is fitted to the scrolling stage and can be enlarged there with the controls, Ctrl and the wheel,
// or two fingers. An enlarged one is dragged with the mouse.
export function createImageView({ document, stage, controls, url, name, onError }) {
  const window = document.defaultView;
  const closed = new AbortController();
  const { signal } = closed;
  const element = document.createElement('div');
  element.className = 'viewer-image';
  const image = document.createElement('img');
  image.alt = name;
  element.append(image);
  // Null while the image is fitted.
  let scale = null;

  // The size that counts as 100%. SVG files without a size of their own fill the stage, which is theirs then.
  let actual = null;

  function measure() {
    const { width, height } = image.getBoundingClientRect();
    actual = { width: Math.max(image.naturalWidth, width), height: Math.max(image.naturalHeight, height) };
  }

  function fittedScale() {
    const style = window.getComputedStyle(stage);
    const room = (size, ...edges) => size - edges.reduce((sum, edge) => sum + parseFloat(style[edge]), 0);
    return Math.min(1,
      room(stage.offsetWidth, 'paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth') / actual.width,
      room(stage.offsetHeight, 'paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth') / actual.height);
  }

  function render() {
    const enlarged = scale !== null;
    element.classList.toggle('is-enlarged', enlarged);
    image.style.width = enlarged ? `${actual.width * scale}px` : '';
    image.draggable = !enlarged;
    if (!enlarged) measure();
    controls.level.textContent = `${Math.round((scale ?? fittedScale()) * 100)}%`;
    controls.zoomOut.setAttribute('aria-disabled', String(!enlarged));
    controls.zoomIn.setAttribute('aria-disabled', String(scale >= MAX_SCALE));
  }

  // Keeps the point of the image at x and y in place, or moves it to another position with the fingers.
  function zoomAt(factor, x, y, toX = x, toY = y) {
    if (!actual) return;
    const before = image.getBoundingClientRect();
    const fitted = fittedScale();
    scale = zoomedScale(scale ?? fitted, factor, fitted);
    render();
    const after = image.getBoundingClientRect();
    const share = (position, start, size) => Math.min(1, Math.max(0, (position - start) / size));
    stage.scrollLeft += after.left + share(x, before.left, before.width) * after.width - toX;
    stage.scrollTop += after.top + share(y, before.top, before.height) * after.height - toY;
  }

  function zoomMiddle(factor) {
    const { left, top, width, height } = stage.getBoundingClientRect();
    zoomAt(factor, left + width / 2, top + height / 2);
  }

  controls.zoomOut.addEventListener('click', () => zoomMiddle(1 / BUTTON_STEP), { signal });
  controls.zoomIn.addEventListener('click', () => zoomMiddle(BUTTON_STEP), { signal });
  controls.level.addEventListener('click', () => {
    scale = null;
    render();
  }, { signal });
  bindWheelZoom(stage, zoomAt, signal);

  let drag = null;
  image.addEventListener('pointerdown', (event) => {
    if (scale === null || event.pointerType === 'touch' || event.button !== 0) return;
    drag = { x: event.clientX + stage.scrollLeft, y: event.clientY + stage.scrollTop };
    image.setPointerCapture(event.pointerId);
    element.classList.add('is-dragged');
  });
  image.addEventListener('pointermove', (event) => {
    if (!drag) return;
    stage.scrollLeft = drag.x - event.clientX;
    stage.scrollTop = drag.y - event.clientY;
  });
  image.addEventListener('lostpointercapture', () => {
    drag = null;
    element.classList.remove('is-dragged');
  });

  let pinch = null;
  const fingers = ([a, b]) => ({
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  });
  const updatePinch = (event) => { pinch = event.touches.length === 2 ? fingers(event.touches) : null; };
  stage.addEventListener('touchstart', (event) => {
    updatePinch(event);
    if (pinch) event.preventDefault();
  }, { passive: false, signal });
  stage.addEventListener('touchmove', (event) => {
    if (!pinch || event.touches.length !== 2) return;
    event.preventDefault();
    const now = fingers(event.touches);
    zoomAt(now.distance / pinch.distance, pinch.x, pinch.y, now.x, now.y);
    pinch = now;
  }, { passive: false, signal });
  for (const type of ['touchend', 'touchcancel']) stage.addEventListener(type, updatePinch, { signal });

  const resized = new window.ResizeObserver(() => {
    if (!actual) return;
    if (scale !== null) scale = zoomedScale(scale, 1, fittedScale());
    render();
  });
  resized.observe(stage);
  signal.addEventListener('abort', () => resized.disconnect());

  image.addEventListener('load', render, { signal });
  image.addEventListener('error', onError, { signal });
  image.src = url;
  return { element, isZoomed: () => scale !== null, destroy: () => closed.abort() };
}
