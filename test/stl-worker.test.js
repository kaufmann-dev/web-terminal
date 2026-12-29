'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('a model loads without Content-Length, which compressing proxies drop', async (t) => {
  const file = new Uint8Array(84 + 50);
  const view = new DataView(file.buffer);
  view.setUint32(80, 1, true);
  [0, 0, 0, 2, 0, 0, 0, 2, 0].forEach((value, index) => view.setFloat32(84 + 12 + index * 4, value, true));

  const messages = [];
  let receive;
  let headers;
  globalThis.self = {
    addEventListener: (type, listener) => { receive = listener; },
    postMessage: (message) => messages.push(message),
  };
  t.after(() => { delete globalThis.self; });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Blob([file]).stream(), { headers }));
  await import('../public/js/stl-worker.mjs');

  headers = { 'X-File-Size': String(file.length), 'Content-Encoding': 'gzip' };
  await receive({ data: '/model.stl' });
  assert.equal(messages.at(-1).model.positions.length, 9);

  headers = { 'X-File-Size': String(file.length + 1) };
  await receive({ data: '/model.stl' });
  assert.deepEqual(messages.at(-1), { failure: 'failed' });
});
