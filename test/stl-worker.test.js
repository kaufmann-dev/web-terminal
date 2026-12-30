'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function stlFile() {
  const file = new Uint8Array(84 + 50);
  const view = new DataView(file.buffer);
  view.setUint32(80, 1, true);
  [0, 0, 0, 2, 0, 0, 0, 2, 0].forEach((value, index) => view.setFloat32(84 + 12 + index * 4, value, true));
  return file;
}

// Runs the worker with these answers of the server, one for each request, and returns its last message.
async function runWorker(t, answers) {
  const messages = [];
  const requests = [];
  let receive;
  globalThis.self = {
    addEventListener: (type, listener) => { receive = listener; },
    postMessage: (message) => messages.push(message),
  };
  t.after(() => { delete globalThis.self; });
  t.mock.method(globalThis, 'setTimeout', (callback) => { queueMicrotask(callback); });
  t.mock.method(globalThis, 'fetch', async (url, { headers } = {}) => {
    requests.push(headers);
    return (answers[requests.length - 1] ?? answers.at(-1))();
  });
  // Every test needs its own worker.
  await import(`../public/js/stl-worker.mjs?test=${encodeURIComponent(t.name)}`);
  await receive({ data: '/model.stl' });
  return { message: messages.at(-1), requests };
}

const headersOf = (file, version = 'one') => ({ 'X-File-Size': String(file.length), 'X-File-Version': version });

// Sends these bytes and then loses the connection.
function cutAfter(bytes, options) {
  let sent = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent) controller.error(new TypeError('network error'));
      else controller.enqueue(bytes);
      sent = true;
    },
  }), options);
}

test('a model loads without Content-Length, which compressing proxies drop', async (t) => {
  const file = stlFile();
  const { message } = await runWorker(t, [
    () => new Response(new Blob([file]).stream(), { headers: { ...headersOf(file), 'Content-Encoding': 'gzip' } }),
  ]);
  assert.equal(message.model.positions.length, 9);
});

test('an interrupted download goes on from where it stopped', async (t) => {
  const file = stlFile();
  const { message, requests } = await runWorker(t, [
    () => cutAfter(file.slice(0, 100), { headers: headersOf(file) }),
    () => { throw new TypeError('Load failed'); },
    () => new Response(file.slice(100), { status: 206, headers: headersOf(file) }),
  ]);
  assert.deepEqual([...message.model.positions], [-1, -1, 0, 1, -1, 0, -1, 1, 0]);
  const rest = { Range: 'bytes=100-', 'If-Range': '"one"' };
  assert.deepEqual(requests, [undefined, rest, rest]);
});

test('an interrupted download starts again if the file has changed', async (t) => {
  const file = stlFile();
  const { message } = await runWorker(t, [
    () => cutAfter(new Uint8Array(120).fill(7), { headers: { 'X-File-Size': '500', 'X-File-Version': 'old' } }),
    () => new Response(file, { headers: headersOf(file, 'new') }),
  ]);
  assert.deepEqual([...message.model.positions], [-1, -1, 0, 1, -1, 0, -1, 1, 0]);
});

test('a download without a connection ends', async (t) => {
  const { message, requests } = await runWorker(t, [() => { throw new TypeError('Load failed'); }]);
  assert.deepEqual(message, { failure: 'interrupted' });
  assert.equal(requests.length, 6);
});

test('an answer that is an error is not asked for again', async (t) => {
  const { message, requests } = await runWorker(t, [() => new Response('', { status: 404 })]);
  assert.deepEqual(message, { failure: 'failed' });
  assert.equal(requests.length, 1);
});
