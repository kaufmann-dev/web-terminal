'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const CONTENT_URL = '/api/files/content/p/notes.md';
let instance = 0;

function fakeTarget(properties = {}) {
  const listeners = {};
  return Object.assign(properties, {
    addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
    emit(type, event = {}) {
      const sent = { button: 0, prevented: false, preventDefault() { sent.prevented = true; }, ...event };
      for (const listener of listeners[type] ?? []) listener(sent);
      return sent;
    },
  });
}

// Runs the page script against a file in memory, whose version is a counter.
async function openEditor(t, content) {
  const file = { content, version: 1, saves: [], status: 200, hold: null };
  const elements = {};
  const text = fakeTarget({ dataset: { contentUrl: CONTENT_URL, maxBytes: '524288' }, readOnly: true, scrollTop: 0,
    selectionStart: 0, selectionEnd: 0, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } });
  let value = '';
  // Like a real textarea, the field knows no other line ending than \n.
  Object.defineProperty(text, 'value', { get: () => value, set: (next) => { value = next.replace(/\r\n?/g, '\n'); } });
  elements['markdown-editor-text'] = text;
  const get = (id) => (elements[`markdown-editor-${id}`] ??= fakeTarget({ hidden: true }));
  get('preview').href = `${CONTENT_URL}?view=markdown`;
  const opened = [];
  const window = fakeTarget({ location: { assign: (url) => opened.push(url) } });
  const document = fakeTarget({ hidden: false, cookie: '', documentElement: { dataset: { theme: 'dark' } },
    getElementById: (id) => get(id.replace('markdown-editor-', '')) });
  const fetch = async (url, { method, body, headers } = {}) => {
    if (url === '/csrf-token') return Response.json({ csrfToken: 'token' });
    if (method !== 'PUT') {
      return new Response(headers?.Range ? file.content.slice(0, 1) : file.content,
        { headers: { 'X-File-Version': String(file.version), 'X-File-Size': String(file.content.length) } });
    }
    await file.hold;
    if (file.status !== 200) return Response.json({ error: 'No.' }, { status: file.status });
    if (new URL(url, 'https://terminal.example').searchParams.get('version') !== String(file.version)) {
      return Response.json({ error: 'Changed.' }, { status: 412 });
    }
    file.content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(body);
    file.saves.push(file.content);
    file.version += 1;
    return Response.json({ version: String(file.version) });
  };
  const originals = { fetch: globalThis.fetch, document: globalThis.document, window: globalThis.window };
  t.after(() => Object.assign(globalThis, originals));
  Object.assign(globalThis, { fetch, document, window });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise(setImmediate); };
  await import(`../public/js/markdown-editor.mjs?instance=${instance += 1}`);
  await settle();
  return {
    file, text, window, document, opened, settle, get,
    type(next) { text.value = next; text.emit('input'); },
    async pass(ms) { t.mock.timers.tick(ms); await settle(); },
    change(next) { file.content = next; file.version += 1; },
  };
}

test('the editor saves shortly after typing and keeps line endings and the byte order mark', async (t) => {
  const { file, text, window, get, type, pass } = await openEditor(t, '\uFEFFa\r\nb\r\n');
  assert.equal(text.readOnly, false);
  assert.equal(text.value, '\uFEFFa\nb\n');
  type('\uFEFFa\nbc\n');
  await pass(500);
  type('\uFEFFa\nbcd\n');
  await pass(500);
  assert.deepEqual(file.saves, []);
  assert.equal(window.emit('beforeunload').prevented, true);
  await pass(300);
  assert.deepEqual(file.saves, ['\uFEFFa\r\nbcd\r\n']);
  assert.equal(get('status').textContent, 'Saved');
  assert.equal(window.emit('beforeunload').prevented, false);
});

test('text typed during a save is saved after it, and never by two saves at once', async (t) => {
  const { file, document, settle, type, pass } = await openEditor(t, 'a');
  let release;
  file.hold = new Promise((resolve) => { release = resolve; });
  type('ab');
  assert.equal(document.emit('keydown', { key: 's', ctrlKey: true }).prevented, true);
  await settle();
  type('abc');
  await pass(800);
  assert.deepEqual(file.saves, []);
  release();
  await settle();
  assert.deepEqual(file.saves, ['ab', 'abc']);
});

test('the preview opens only after everything is saved', async (t) => {
  const { file, text, opened, settle, get, type } = await openEditor(t, 'a');
  assert.equal(get('preview').emit('click', { ctrlKey: true }).prevented, false);
  file.status = 403;
  type('ab');
  assert.equal(get('preview').emit('click').prevented, true);
  await settle();
  assert.deepEqual(opened, []);
  assert.equal(get('alert').hidden, false);
  assert.equal(get('alert-action').textContent, 'Retry');
  assert.equal(get('keep').hidden, true);
  assert.equal(text.value, 'ab');

  file.status = 200;
  get('preview').emit('click');
  await settle();
  assert.deepEqual(file.saves, ['ab']);
  assert.deepEqual(opened, [`${CONTENT_URL}?view=markdown`]);
  assert.equal(get('alert').hidden, true);
});

test('a conflict overwrites nothing until the user has chosen a version', async (t) => {
  const { file, text, window, opened, settle, get, type, pass, change } = await openEditor(t, 'a');
  const conflict = async () => {
    type(`${text.value} mine`);
    change('theirs');
    await pass(800);
    assert.equal(get('alert').hidden, false);
    assert.equal(get('keep').hidden, false);
  };
  await conflict();
  type(`${text.value}!`);
  await pass(800);
  window.emit('focus');
  get('preview').emit('click');
  await settle();
  assert.deepEqual([file.content, text.value, opened], ['theirs', 'a mine!', []]);
  get('keep').emit('click');
  await settle();
  assert.deepEqual([file.content, get('alert').hidden], ['a mine!', true]);

  await conflict();
  get('alert-action').emit('click');
  await settle();
  assert.deepEqual([file.content, text.value, get('alert').hidden], ['theirs', 'theirs', true]);

  // Keeping a text that is back to what was saved last still replaces the other one.
  await conflict();
  text.value = 'theirs';
  change('newer');
  get('keep').emit('click');
  await settle();
  assert.equal(file.content, 'theirs');
});

test('returning to the page shows a changed file and keeps unsaved text', async (t) => {
  const { file, text, window, settle, get, type, change } = await openEditor(t, 'one two');
  Object.assign(text, { selectionStart: 3, selectionEnd: 5, scrollTop: 40 });
  change('one two three');
  window.emit('focus');
  await settle();
  assert.deepEqual([text.value, text.selectionStart, text.selectionEnd, text.scrollTop], ['one two three', 3, 5, 40]);
  assert.equal(get('status').textContent, 'Updated from disk');

  // Typing while the file is loading discards what was loaded.
  change('other');
  window.emit('focus');
  type('mine');
  await settle();
  assert.equal(text.value, 'mine');
  window.emit('focus');
  await settle();
  assert.deepEqual([file.content, get('keep').hidden], ['other', false]);
});
