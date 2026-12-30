import { splitParts } from './stl-parts.mjs';
import { readStl } from './stl-reader.mjs';

const PROGRESS_INTERVAL_MS = 100;
// Between attempts that bring nothing new.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 8000];

// Fills one buffer, because collecting the pieces first would need the memory of a large file twice. Phones often lose the
// connection during a long download, so it goes on from where it stopped, unless the file has changed since.
async function download(url) {
  let bytes = null;
  let version = '';
  let loaded = 0;
  let reported = 0;
  let failures = 0;
  while (!bytes || loaded < bytes.length) {
    if (failures) {
      if (failures > RETRY_DELAYS_MS.length) throw Object.assign(new Error('The connection was lost.'), { code: 'interrupted' });
      await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAYS_MS[failures - 1]); });
    }
    failures += 1;
    const response = await fetch(url, loaded
      ? { headers: { Range: `bytes=${loaded}-`, 'If-Range': `"${version}"` }, cache: 'no-store' } : {}).catch(() => null);
    if (!response) continue;
    if (!response.ok) throw new Error(`The server answered with ${response.status}.`);
    if (response.status !== 206) {
      bytes = new Uint8Array(Number(response.headers.get('X-File-Size')));
      version = response.headers.get('X-File-Version');
      loaded = 0;
    }
    for (const reader = response.body.getReader(); ;) {
      const { done, value } = await reader.read().catch(() => ({ done: true }));
      if (done) break;
      bytes.set(value, loaded);
      loaded += value.length;
      failures = 1;
      if (performance.now() - reported >= PROGRESS_INTERVAL_MS) {
        reported = performance.now();
        self.postMessage({ progress: loaded / bytes.length });
      }
    }
  }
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
