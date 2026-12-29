import { icon } from './icons.mjs';
import { createPartsList } from './model-parts.mjs';

const VENDOR = '/vendor/three';
// Every model is drawn at this size, whatever its unit, so that the distances below suit all of them.
const RADIUS = 100;
const FIELD_OF_VIEW = 35;
const MARGIN = 1.05;
const MIN_DISTANCE = RADIUS / 50;
const MAX_FITTED_DISTANCES = 4;
const BUTTON_STEP = 1.25;
const WHEEL_ZOOM_SPEED = 3;
const MAX_PIXEL_RATIO = 2;
const MODEL_COLOR = 0xaeb6b8;
const PART_COLORS = [0x4c9be8, 0xf2994a, 0x4cb782, 0xe573a8, 0xe8c547, 0x9b7be8, 0x3fc1c1, 0xe5645c];
const FAINT_OPACITY = 0.16;
const PICTURE_SIZE = { width: 144, height: 112 };
// The list of parts opens by itself where it leaves enough room for the model.
const MIN_WIDTH_WITH_LIST = 640;
const MAX_CLICK_MOVE_PX = 6;
const POINTED_MS = 700;

// From where the camera looks at the model. Up is Z, as in CAD programs and slicers, and the front faces -Y. Left and
// right are those of someone who looks at the front. The views from the top and bottom are a little off the axis, so that
// the front is at the bottom and top of them.
const START = [0.6, -1, 0.5];
const VIEWS = {
  Front: [0, -1, 0], Back: [0, 1, 0], Left: [-1, 0, 0], Right: [1, 0, 0], Top: [0, -0.0001, 1], Bottom: [0, -0.0001, -1],
};

let library = null;

// Three.js is large, so it loads with the first model.
function loadLibrary() {
  library ??= Promise.all([import(`${VENDOR}/three.module.js`), import(`${VENDOR}/OrbitControls.js`)])
    .then(([three, { OrbitControls }]) => ({ three, OrbitControls }))
    .catch((error) => {
      library = null;
      throw error;
    });
  return library;
}

// The distance from which a sphere around the model fills the narrower side of the view.
export function fittedDistance(aspect) {
  const vertical = (FIELD_OF_VIEW * Math.PI) / 360;
  const narrower = Math.min(vertical, Math.atan(Math.tan(vertical) * aspect));
  return (RADIUS * MARGIN) / Math.sin(narrower);
}

// Draws only as deep as the model reaches, which keeps the depth precise. The depth counts along the line of sight and
// not to the middle of the model, which is farther away when the camera looks past it: the front would be cut off.
export function fitDepth(camera) {
  const sight = camera.getWorldDirection(camera.position.clone());
  const depth = -camera.position.dot(sight);
  camera.near = depth - RADIUS * MARGIN;
  camera.far = depth + RADIUS * MARGIN;
  // An orthographic camera also shows what lies behind it.
  if (!camera.isOrthographicCamera) {
    camera.near = Math.max(camera.near, RADIUS / 1000);
    camera.far = Math.max(camera.far, camera.near * 2);
  }
  camera.updateProjectionMatrix();
}

// A part that is most of the model, such as the bone around implants, stays gray. The others repeat the colors in
// lighter and darker tones.
export function partColors(three, parts) {
  const triangles = parts.reduce((sum, { count }) => sum + count, 0);
  const gray = parts[0].count >= triangles / 2 ? 1 : 0;
  return parts.map((_, index) => {
    if (index < gray) return new three.Color(MODEL_COLOR);
    const tone = Math.floor((index - gray) / PART_COLORS.length) % 3;
    const color = new three.Color(PART_COLORS[(index - gray) % PART_COLORS.length]);
    return tone ? color.lerp(new three.Color(tone === 1 ? 0xffffff : 0x000000), 0.45) : color;
  });
}

// Draws the edges of the triangles on the shaded surface. The wireframe of Three.js would need a list of all edges, which
// takes long to build for large files, and it cannot shade flat triangles. Where triangles are only a few pixels
// large, the edges fade, because they would cover everything.
function addEdges(material, visible) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.edges = visible;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCorner;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vCorner = vec3(equal(ivec3(gl_VertexID % 3), ivec3(0, 1, 2)));`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCorner;\nuniform float edges;')
      .replace('#include <opaque_fragment>', `#include <opaque_fragment>
        vec3 pixel = fwidth(vCorner);
        vec3 inside = smoothstep(vec3(0.0), pixel * 1.3, vCorner);
        float edge = 1.0 - min(inside.x, min(inside.y, inside.z));
        edge *= 1.0 - smoothstep(0.15, 0.5, max(pixel.x, max(pixel.y, pixel.z)));
        gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.02), edge * edges * 0.8);`);
  };
}

// A 3D model that is turned, moved, and zoomed with the mouse or fingers. `loaded` rejects with a code if it cannot be
// shown, and `destroy` ends the download and frees the graphics memory.
export function createModelView({ document, url, name }) {
  const window = document.defaultView;
  const closed = new AbortController();
  const { signal } = closed;

  const element = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  };
  const button = (className, title, ...children) => {
    const node = element('button', className, ...children);
    Object.assign(node, { type: 'button', title, disabled: true });
    return node;
  };
  const iconButton = (iconName, label) => {
    const node = button('icon-button', label, icon(iconName));
    node.setAttribute('aria-label', label);
    return node;
  };

  const views = Object.keys(VIEWS).map((label) => button('button button-small', `${label} view`, label));
  const edgesToggle = iconButton('grid-3x3', 'Show triangle edges');
  edgesToggle.title = 'Show triangle edges (zoom in on fine models)';
  edgesToggle.setAttribute('aria-pressed', 'false');
  const orthographicToggle = iconButton('cuboid', 'Orthographic view');
  orthographicToggle.title = 'Orthographic view (without perspective)';
  orthographicToggle.setAttribute('aria-pressed', 'false');
  const partsToggle = button('button button-small', 'Show the parts');
  partsToggle.hidden = true;
  const status = element('span', 'model-status', 'Loading…');
  status.setAttribute('role', 'status');
  const zoomOut = iconButton('minus', 'Zoom out');
  const zoomReset = button('button zoom-level', 'Reset view', '100%');
  const zoomIn = iconButton('plus', 'Zoom in');
  const canvas = element('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `3D model ${name}`);
  const space = element('div', 'model-space', canvas, status);
  const body = element('div', 'model-body', space);
  const root = element('div', 'model-view',
    element('div', 'model-tools', element('div', 'model-directions', ...views), partsToggle, orthographicToggle, edgesToggle,
      element('div', 'zoom-tools', zoomOut, zoomReset, zoomIn)),
    body);

  function readModel() {
    const worker = new window.Worker(new URL('./stl-worker.mjs', import.meta.url), { type: 'module' });
    signal.addEventListener('abort', () => worker.terminate());
    return new Promise((resolve, reject) => {
      const fail = (code) => reject(Object.assign(new Error('The model could not be read.'), { code }));
      worker.addEventListener('error', () => fail('failed'));
      worker.addEventListener('message', ({ data }) => {
        if (data.progress) {
          status.textContent = `Loading… ${Math.round(data.progress * 100)}%`;
          return;
        }
        worker.terminate();
        if (data.model) resolve(data.model);
        else fail(data.failure);
      });
      worker.postMessage(new URL(url, window.location.href).href);
    });
  }

  function createRenderer(three) {
    try {
      const renderer = new three.WebGLRenderer({ canvas, antialias: true, alpha: true });
      // Browsers keep only a few of these contexts, and every file gets its own.
      signal.addEventListener('abort', () => {
        renderer.dispose();
        renderer.forceContextLoss();
      });
      return renderer;
    } catch (cause) {
      throw Object.assign(new Error('WebGL is not available.', { cause }), { code: 'unsupported' });
    }
  }

  function show({ three, OrbitControls }, renderer, { positions, radius, parts }) {
    const edges = { value: 0 };
    const corners = new three.BufferAttribute(positions, 3);
    const scale = RADIUS / radius;
    const disposables = [];
    const keep = (disposable) => {
      disposables.push(disposable);
      return disposable;
    };
    const lambert = (color, options) => keep(new three.MeshLambertMaterial({ color, flatShading: true, side: three.DoubleSide, ...options }));
    // Writes only the depth of a faint part, so that nothing of its inside shows through its surface.
    const depth = keep(new three.MeshBasicMaterial({ colorWrite: false, transparent: true, side: three.DoubleSide }));
    const colors = partColors(three, parts);
    const model = new three.Group();
    model.scale.setScalar(scale);
    // All parts draw from the same corners in the graphics memory.
    const meshes = parts.map(({ start, count }, index) => {
      const geometry = keep(new three.BufferGeometry());
      geometry.setAttribute('position', corners);
      geometry.setDrawRange(start * 3, count * 3);
      geometry.boundingSphere = new three.Sphere(new three.Vector3(), radius);
      const solid = lambert(colors[index]);
      addEdges(solid, edges);
      const mesh = new three.Mesh(geometry, solid);
      const depthMesh = new three.Mesh(geometry, depth);
      depthMesh.visible = false;
      depthMesh.renderOrder = 1;
      model.add(mesh, depthMesh);
      return { mesh, depthMesh, solid, faint: lambert(colors[index], { transparent: true, opacity: FAINT_OPACITY, depthWrite: false }), shown: true };
    });

    const perspective = new three.PerspectiveCamera(FIELD_OF_VIEW);
    const orthographic = new three.OrthographicCamera();
    // The controls read this once.
    for (const { up } of [perspective, orthographic]) up.set(0, 0, 1);
    let camera = perspective;
    // This light moves with the camera, so that the visible side is never dark.
    const light = new three.DirectionalLight(0xffffff, 2.4);
    light.position.set(-0.5, 0.8, 1);
    camera.add(light, light.target);
    const sky = new three.HemisphereLight(0xffffff, 0x8a8f90, 1.1);
    sky.position.set(0, 0, 1);
    const scene = new three.Scene();
    scene.add(model, perspective, orthographic, sky);

    // A pinch follows the fingers, but a notch of the wheel would hardly zoom at the same speed.
    canvas.addEventListener('wheel', () => { controls.zoomSpeed = WHEEL_ZOOM_SPEED; }, { capture: true, passive: true, signal });
    canvas.addEventListener('pointerdown', () => { controls.zoomSpeed = 1; }, { capture: true, signal });
    const controls = new OrbitControls(camera, canvas);
    controls.zoomToCursor = true;
    controls.minDistance = MIN_DISTANCE;

    let frame = 0;
    let fitted = 0;

    // The perspective camera zooms by its distance. The orthographic one stays at the fitted distance.
    const getZoom = () => (camera === orthographic ? camera.zoom : fitted / controls.getDistance());
    function setZoom(zoom) {
      if (camera === orthographic) camera.zoom = zoom;
      camera.position.sub(controls.target).setLength(camera === orthographic ? fitted : fitted / zoom).add(controls.target);
      controls.update();
    }

    function draw() {
      frame = 0;
      fitDepth(camera);
      renderer.render(scene, camera);
      zoomReset.textContent = `${Math.round(getZoom() * 100)}%`;
    }
    // Nothing is drawn while nothing changes.
    const requestDraw = () => { frame ||= window.requestAnimationFrame(draw); };

    function lookFrom(direction) {
      controls.target.set(0, 0, 0);
      camera.position.set(...direction);
      setZoom(1);
      requestDraw();
    }

    // What lies at the point around which the model turns keeps its size.
    function setOrthographic(on) {
      const zoom = getZoom();
      const next = on ? orthographic : perspective;
      next.position.copy(camera.position);
      next.add(light, light.target);
      camera = next;
      controls.object = next;
      setZoom(zoom);
      requestDraw();
    }

    // Keeps the zoom in relation to the fitted view.
    function resize() {
      const { clientWidth: width, clientHeight: height } = space;
      if (!width || !height) return;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
      renderer.setSize(width, height, false);
      const zoom = fitted && getZoom();
      const aspect = width / height;
      fitted = fittedDistance(aspect);
      controls.maxDistance = fitted * MAX_FITTED_DISTANCES;
      controls.minZoom = 1 / MAX_FITTED_DISTANCES;
      controls.maxZoom = fitted / MIN_DISTANCE;
      perspective.aspect = aspect;
      const top = fitted * Math.tan((FIELD_OF_VIEW * Math.PI) / 360);
      Object.assign(orthographic, { left: -top * aspect, right: top * aspect, top, bottom: -top });
      if (!zoom) {
        lookFrom(START);
        return;
      }
      setZoom(zoom);
      // Setting the size has cleared the canvas.
      window.cancelAnimationFrame(frame);
      draw();
    }

    // A small picture of each part, which tells them apart in the list.
    function takePictures() {
      const { width, height } = PICTURE_SIZE;
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      const pictures = parts.map((part, index) => {
        meshes.forEach(({ mesh }, other) => { mesh.visible = other === index; });
        const center = new three.Vector3(...part.center).multiplyScalar(scale);
        const size = part.radius * scale;
        // The box around a part has corners that the part does not reach.
        const distance = fittedDistance(camera.aspect) * (size / RADIUS) * 0.9;
        camera.position.set(...START).setLength(distance).add(center);
        camera.lookAt(center);
        camera.near = Math.max(distance - size * MARGIN, distance / 1000);
        camera.far = distance + size * MARGIN;
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        const picture = element('canvas');
        Object.assign(picture, PICTURE_SIZE);
        picture.getContext('2d').drawImage(canvas, 0, 0);
        return picture;
      });
      for (const { mesh } of meshes) mesh.visible = true;
      return pictures;
    }

    function pointAt(index) {
      meshes.forEach(({ solid }, other) => {
        solid.emissive.copy(colors[other]).multiplyScalar(other === index ? 0.45 : 0);
      });
      requestDraw();
    }

    // The part under a point of the canvas, or -1. Draws only this pixel, with the number of each part as its color:
    // a search through all triangles would take long for large files.
    let pickers = null;
    function partAt(x, y) {
      pickers ??= {
        target: keep(new three.WebGLRenderTarget(1, 1)),
        materials: meshes.map((_, index) => {
          const material = keep(new three.MeshBasicMaterial({ side: three.DoubleSide }));
          material.color.setRGB((index + 1) / 255, 0, 0);
          return material;
        }),
      };
      const before = meshes.map(({ mesh, depthMesh }) => [mesh.visible, mesh.material, depthMesh.visible]);
      meshes.forEach(({ mesh, depthMesh, shown }, index) => {
        mesh.visible = shown;
        mesh.material = pickers.materials[index];
        depthMesh.visible = false;
      });
      camera.setViewOffset(canvas.clientWidth, canvas.clientHeight, x, y, 1, 1);
      renderer.setRenderTarget(pickers.target);
      renderer.render(scene, camera);
      const pixel = new Uint8Array(4);
      renderer.readRenderTargetPixels(pickers.target, 0, 0, 1, 1, pixel);
      renderer.setRenderTarget(null);
      camera.clearViewOffset();
      meshes.forEach(({ mesh, depthMesh }, index) => { [mesh.visible, mesh.material, depthMesh.visible] = before[index]; });
      return pixel[0] - 1;
    }

    function showParts() {
      const list = createPartsList({
        document,
        pictures: takePictures(),
        onPoint: pointAt,
        onChange(shown, faint) {
          meshes.forEach((part, index) => {
            part.shown = shown.has(index);
            part.mesh.visible = part.shown || faint;
            part.mesh.material = part.shown ? part.solid : part.faint;
            // Faint parts lie over the others, each after its own depth.
            part.mesh.renderOrder = part.shown ? 0 : 2;
            part.depthMesh.visible = !part.shown && faint;
          });
          requestDraw();
        },
      });
      const setOpen = (open) => {
        list.element.hidden = !open;
        partsToggle.setAttribute('aria-pressed', String(open));
      };
      body.append(list.element);
      partsToggle.append(icon('layers'), `${parts.length} parts`);
      partsToggle.hidden = false;
      partsToggle.addEventListener('click', () => setOpen(list.element.hidden));
      setOpen(root.clientWidth >= MIN_WIDTH_WITH_LIST);

      // A click, not the end of turning the model, marks the part under it.
      let pressed = null;
      let timer = 0;
      canvas.addEventListener('pointerdown', ({ isPrimary, button: pressedButton, offsetX, offsetY }) => {
        pressed = isPrimary && !pressedButton ? [offsetX, offsetY] : null;
      }, { signal });
      canvas.addEventListener('pointerup', ({ offsetX, offsetY }) => {
        if (!pressed || Math.hypot(offsetX - pressed[0], offsetY - pressed[1]) > MAX_CLICK_MOVE_PX) return;
        pressed = null;
        const part = partAt(offsetX, offsetY);
        if (part >= 0) setOpen(true);
        list.mark(part);
        pointAt(part);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { if (!signal.aborted) pointAt(-1); }, POINTED_MS);
      }, { signal });
    }

    if (parts.length > 1) showParts();
    controls.addEventListener('change', requestDraw);
    canvas.addEventListener('webglcontextrestored', requestDraw, { signal });
    zoomOut.addEventListener('click', () => controls.dollyOut(1 / BUTTON_STEP));
    zoomIn.addEventListener('click', () => controls.dollyIn(1 / BUTTON_STEP));
    zoomReset.addEventListener('click', () => lookFrom(START));
    views.forEach((view) => view.addEventListener('click', () => lookFrom(VIEWS[view.textContent])));
    orthographicToggle.addEventListener('click', () => {
      const on = camera !== orthographic;
      setOrthographic(on);
      orthographicToggle.setAttribute('aria-pressed', String(on));
    });
    edgesToggle.addEventListener('click', () => {
      edges.value = edges.value ? 0 : 1;
      edgesToggle.setAttribute('aria-pressed', String(Boolean(edges.value)));
      requestDraw();
    });

    // Also reports the first size.
    const resized = new window.ResizeObserver(resize);
    resized.observe(space);
    status.textContent = '';
    for (const control of [...views, partsToggle, orthographicToggle, edgesToggle, zoomOut, zoomReset, zoomIn]) control.disabled = false;
    signal.addEventListener('abort', () => {
      window.cancelAnimationFrame(frame);
      resized.disconnect();
      controls.dispose();
      for (const disposable of disposables) disposable.dispose();
    });
  }

  async function load() {
    const reading = readModel();
    // Its failure is handled below, once the library is there.
    reading.catch(() => {});
    const loadedLibrary = await loadLibrary();
    signal.throwIfAborted();
    const renderer = createRenderer(loadedLibrary.three);
    const model = await reading;
    signal.throwIfAborted();
    show(loadedLibrary, renderer, model);
  }

  return { element: root, loaded: load(), destroy: () => closed.abort() };
}
