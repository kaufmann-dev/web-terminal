import { splitParts } from './stl-parts.mjs';
import { readStl } from './stl-reader.mjs';

const PROGRESS_INTERVAL_MS = 100;

// Fills one buffer, because collecting the pieces first would need the memory of a large file twice.
async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The server answered with ${response.status}.`);
  const total = Number(response.headers.get('X-File-Size'));
  const bytes = new Uint8Array(total);
  let loaded = 0;
  let reported = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes.set(value, loaded);
    loaded += value.length;
    if (performance.now() - reported >= PROGRESS_INTERVAL_MS) {
      reported = performance.now();
      self.postMessage({ progress: loaded / total });
    }
  }
  if (loaded !== total) throw new Error('The file changed while it was loading.');
  return bytes.buffer;
}

self.addEventListener('message', async ({ data: url }) => {
  try {
    const { positions, radius } = readStl(await download(url));
    self.postMessage({ model: { positions, radius, parts: splitParts(positions) } }, [positions.buffer]);
  } catch (error) {
    self.postMessage({ failure: error.code ?? 'failed' });
  }
});
