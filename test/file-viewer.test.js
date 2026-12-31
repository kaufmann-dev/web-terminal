'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'terminal.html'), 'utf8');

// The few DOM features the viewer needs.
class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.children = [];
    this.isConnected = true;
  }

  setAttribute(name, value) { this.attributes[name] = value; }

  getAttribute(name) { return this.attributes[name]; }

  removeAttribute(name) { delete this.attributes[name]; }

  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }

  emit(type, event = {}) {
    for (const listener of this.listeners[type] ?? []) listener({ target: this, preventDefault() {}, ...event });
  }

  append(...children) { this.children.push(...children); }

  replaceChildren(...children) { this.children = children; }

  closest() { return null; }

  before(node) { this.preceding = node; }

  matches() { return false; }

  contains(node) { return this.children.includes(node); }

  scrollIntoView() {}

  focus() { this.focused = true; }

  showModal() { this.open = true; }

  close() { this.open = false; this.emit('close'); }
}

async function createViewer(t, responses, options = {}) {
  const { createFileViewer } = await import('../public/js/file-viewer.mjs');
  const elements = {};
  const document = {
    defaultView: { location: { origin: 'https://terminal.example' } },
    getElementById: (id) => {
      assert.match(view, new RegExp(`id="${id}"`), id);
      return (elements[id] ??= new FakeElement(id));
    },
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_namespace, tag) => new FakeElement(tag),
  };
  const originals = { fetch: globalThis.fetch, document: globalThis.document };
  t.after(() => Object.assign(globalThis, originals));
  globalThis.document = document;
  const requests = [];
  globalThis.fetch = async (url, { headers, signal }) => {
    requests.push([url, headers.Range]);
    const response = await responses(decodeURIComponent(url.split('/').at(-1)));
    signal.throwIfAborted();
    return response;
  };
  let expired = 0;
  const images = [];
  const imageView = ({ url }) => {
    const image = { element: { url }, zoomed: false, destroyed: false, isZoomed: () => image.zoomed, destroy() { image.destroyed = true; } };
    images.push(image);
    return image;
  };
  let check;
  const watch = (_document, _dialog, action) => {
    check = action;
    return () => {};
  };
  const viewer = createFileViewer({ document, onAuthExpired: () => { expired += 1; }, imageView, watch, ...options });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return { viewer, images, requests, settle, check: () => check(), get: (id) => elements[`viewer-${id}`], expired: () => expired };
}

const file = (type, body = 'x', size = body.length, version = '1') => new Response(body, { status: 206,
  headers: { 'Content-Type': type, 'Content-Range': `bytes 0-${body.length - 1}/${size}`, 'X-File-Version': version } });
const list = (...names) => names.map((name) => ({ name, path: `/p/${name}` }));

test('previews are listed in the order they were added, without hidden files', async () => {
  const { fileName, previewItems } = await import('../public/js/file-viewer.mjs');
  assert.equal(fileName('/tmp/a/b.png'), 'b.png');
  assert.deepEqual(previewItems({ directory: '/tmp/p', files: [
    { name: 'c.png', modified: 1, size: 3, version: 'v3' }, { name: 'b.png', modified: 2, size: 2 }, { name: '.x', modified: 0 }, { name: 'a.png', modified: 2, size: 1 },
  ] }), [
    { name: 'c.png', size: 3, version: 'v3', path: '/tmp/p/c.png' }, { name: 'a.png', size: 1, version: undefined, path: '/tmp/p/a.png' },
    { name: 'b.png', size: 2, version: undefined, path: '/tmp/p/b.png' },
  ]);
});

test('only a plain click opens the viewer instead of a tab', async () => {
  const { isPlainClick } = await import('../public/js/dialogs.mjs');
  assert.equal(isPlainClick({ button: 0 }), true);
  assert.equal(isPlainClick({ button: 1 }), false);
  for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) assert.equal(isPlainClick({ button: 0, [key]: true }), false, key);
});

test('zooming out ends at the fitted image and zooming in at ten times the actual size', async () => {
  const { zoomedScale } = await import('../public/js/image-view.mjs');
  assert.equal(zoomedScale(0.5, 1.25, 0.5), 0.625);
  assert.equal(zoomedScale(0.625, 1 / 1.25, 0.5), null);
  assert.equal(zoomedScale(0.6, 0.1, 0.5), null);
  assert.equal(zoomedScale(1, 1.25, 1), 1.25);
  assert.equal(zoomedScale(9, 1.25, 1), 10);
  // The window has grown until the whole image fits at its current size.
  assert.equal(zoomedScale(0.8, 1, 0.9), null);
});

test('the viewer steps with buttons, arrow keys, and swipes and stops at both ends', async (t) => {
  const { viewer, images, settle, get } = await createViewer(t, () => file('image/png'));
  viewer.open({ items: list('a.png', 'b.png', 'c.png'), index: 1 });
  await settle();
  assert.equal(get('dialog').open, true);
  const shown = () => [get('title').textContent, get('position').textContent];
  assert.deepEqual(shown(), ['b.png', '2 of 3']);
  assert.equal(get('stage').children[0].url, '/api/files/content/p/b.png?version=1');

  get('next').emit('click');
  get('next').emit('click');
  assert.deepEqual(shown(), ['c.png', '3 of 3']);
  assert.equal(get('next').attributes['aria-disabled'], 'true');
  get('dialog').emit('keydown', { key: 'ArrowLeft' });
  get('dialog').emit('keydown', { key: 'ArrowLeft', altKey: true });
  assert.deepEqual(shown(), ['b.png', '2 of 3']);
  await settle();

  const swipe = (from, to, y = 0) => {
    get('stage').emit('pointerdown', { pointerType: 'touch', isPrimary: true, clientX: from, clientY: 0 });
    get('stage').emit('pointerup', { isPrimary: true, clientX: to, clientY: y });
  };
  swipe(200, 180);
  swipe(200, 100, 90);
  assert.deepEqual(shown(), ['b.png', '2 of 3']);
  swipe(100, 200);
  assert.deepEqual(shown(), ['a.png', '1 of 3']);
  await settle();

  // While an image is enlarged, swipes and the arrow keys move it, except in the list.
  assert.equal(get('zoom').hidden, false);
  images.at(-1).zoomed = true;
  const moves = [];
  get('stage').scrollBy = (x, y) => moves.push([x, y]);
  get('dialog').emit('keydown', { key: 'ArrowRight' });
  get('dialog').emit('keydown', { key: 'ArrowUp' });
  assert.deepEqual(moves, [[80, 0], [0, -80]]);
  swipe(200, 100);
  assert.deepEqual(shown(), ['a.png', '1 of 3']);
  get('dialog').emit('keydown', { key: 'ArrowDown', target: get('list').children[0] });
  assert.deepEqual(shown(), ['b.png', '2 of 3']);
  await settle();
  assert.deepEqual(images.map((image) => image.destroyed), images.map((_, index) => index < images.length - 1));

  get('close').emit('click');
  assert.equal(get('dialog').open, false);
  assert.deepEqual(get('stage').children, []);
  assert.equal(images.at(-1).destroyed, true);
  assert.equal(get('zoom').hidden, true);
});

test('the viewer shows every type of file in its own way', async (t) => {
  const responses = {
    'a.html': file('text/plain; charset=utf-8'), 'a.md': file('text/plain; charset=utf-8'),
    'a.mp4': file('video/mp4'), 'a.jsonl': file('text/plain; charset=utf-8'),
    'a.txt': file('text/plain; charset=utf-8', 'héllo', 700 * 1024), 'a.bin': file('application/octet-stream'),
    empty: new Response(null, { status: 416 }), gone: new Response('{}', { status: 400 }),
  };
  const { viewer, requests, settle, get, expired } = await createViewer(t,
    (name) => responses[name]?.clone() ?? new Response('{}', { status: 401 }));
  const show = async (name) => {
    viewer.open({ items: list(name), index: 0 });
    await settle();
    return get('stage').children;
  };

  const [page] = await show('a.html');
  assert.equal(page.tag, 'iframe');
  assert.equal(page.src, '/api/files/content/p/a.html?view=html');
  assert.equal(page.attributes.sandbox, 'allow-scripts allow-forms');
  assert.equal(get('footer').hidden, true, 'one file has nothing to step through');
  assert.equal(get('source').hidden, false);
  get('source').emit('click');
  await settle();
  assert.equal(get('stage').children[0].tag, 'pre');
  assert.equal(get('open').href, '/api/files/content/p/a.html');

  const [reader] = await show('a.md');
  assert.equal(reader.src, '/api/files/content/p/a.md?view=markdown');
  assert.deepEqual([get('edit').hidden, get('edit').href], [false, '/api/files/content/p/a.md?view=edit']);
  assert.deepEqual([get('open').hidden, get('open').href], [false, '/api/files/content/p/a.md?view=markdown']);
  reader.contentWindow = { location: { href: 'https://terminal.example/api/files/content/p/other.md?view=markdown' } };
  reader.emit('load');
  assert.equal(get('title').textContent, 'other.md');
  assert.equal(get('download').href, '/api/files/content/p/other.md?download=1');
  assert.equal(get('edit').href, '/api/files/content/p/other.md?view=edit');

  const [video] = await show('a.mp4');
  assert.equal(get('edit').hidden, true);
  assert.equal(video.tag, 'video');
  assert.equal(video.src, '/api/files/content/p/a.mp4?version=1#t=0.001');
  video.emit('error');
  assert.equal(get('stage').children[0].children[2].download, 'a.mp4');
  const [table] = await show('a.jsonl');
  assert.deepEqual([table.tag, table.src], ['iframe', '/api/files/content/p/a.jsonl?view=jsonl']);
  assert.deepEqual([get('edit').hidden, get('edit').href, get('open').hidden], [false, '/api/files/content/p/a.jsonl?view=jsonl', true]);
  const [note, text] = await show('a.txt');
  assert.match(note.textContent, /first 512 KiB of 700/);
  assert.equal(text.textContent, 'héllo');
  assert.deepEqual(requests.at(-1), ['/api/files/content/p/a.txt', 'bytes=0-524287']);
  assert.match((await show('a.bin'))[0].children[1].textContent, /cannot be shown here/);
  assert.equal((await show('empty'))[0].textContent, 'This file is empty.');
  assert.match((await show('gone'))[0].textContent, /moved or deleted/);
  await show('login.png');
  assert.equal(expired(), 1);
});

test('the list shows all files, marks the open one, and opens any of them', async (t) => {
  const { viewer, settle, get } = await createViewer(t, () => file('image/png'));
  const items = list('a.png', 'b.md', 'big.png');
  items[2].size = 6 * 1024 * 1024;
  viewer.open({ items, index: 0 });
  await settle();
  const rows = get('list').children;
  const open = () => rows.map((row) => row.attributes['aria-current'] === 'true');
  assert.deepEqual(rows.map((row) => row.children[1].textContent), ['a.png', 'b.md', 'big.png']);
  assert.deepEqual(rows.map((row) => row.children[0].children[0].tag), ['img', 'svg', 'svg'], 'only small images are their own thumbnail');
  assert.deepEqual(open(), [true, false, false]);
  rows[2].emit('click');
  assert.equal(get('title').textContent, 'big.png');
  assert.deepEqual(open(), [false, false, true]);
  get('dialog').emit('keydown', { key: 'ArrowUp' });
  assert.deepEqual(open(), [false, false, true], 'up and down scroll outside the list');
  get('dialog').emit('keydown', { key: 'ArrowUp', target: rows[2] });
  assert.deepEqual(open(), [false, true, false]);
  assert.equal(rows[1].focused, true);
  await settle();
  viewer.open({ items: list('a.png'), index: 0 });
  assert.equal(get('list').hidden, true);
});

test('a PDF gets its own view, which ends with it, or a card if it cannot be shown', async (t) => {
  const views = [];
  const pdfView = ({ url, name }) => {
    const view = { url, name, element: new FakeElement('div'), wide: false, destroyed: 0 };
    Object.assign(view, { isWide: () => view.wide, destroy: () => { view.destroyed += 1; } });
    view.loaded = new Promise((_resolve, reject) => { view.fail = (error) => reject(error); });
    views.push(view);
    return view;
  };
  const { viewer, settle, get } = await createViewer(t, () => file('application/pdf'), { pdfView });
  viewer.open({ items: list('a.pdf', 'b.pdf', 'c.pdf'), index: 0 });
  await settle();
  assert.deepEqual([views[0].url, views[0].name], ['/api/files/content/p/a.pdf', 'a.pdf']);
  assert.deepEqual(get('stage').children, [views[0].element]);
  assert.equal(get('source').hidden, true);

  views[0].wide = true;
  get('dialog').emit('keydown', { key: 'ArrowRight' });
  assert.equal(get('title').textContent, 'a.pdf', 'the arrow keys scroll a page that is wider than the view');
  views[0].wide = false;
  get('dialog').emit('keydown', { key: 'ArrowRight' });
  await settle();
  assert.equal(views[0].destroyed, 1);
  views[0].fail(new Error('too late'));
  await settle();
  assert.deepEqual(get('stage').children, [views[1].element]);

  const card = () => get('stage').children[0].children;
  views[1].fail(Object.assign(new Error('locked'), { name: 'PasswordException' }));
  await settle();
  assert.match(card()[1].textContent, /password/);
  assert.deepEqual([card()[2].href, card()[2].target], ['/api/files/content/p/b.pdf', '_blank']);
  get('next').emit('click');
  await settle();
  views[2].fail(new Error('damaged'));
  await settle();
  assert.equal(card()[2].download, 'c.pdf');
  get('previous').emit('click');
  await settle();
  get('close').emit('click');
  assert.deepEqual(views.map((view) => view.destroyed), [1, 1, 1, 1]);
});

test('a model gets its own view, which ends with it, or a card if it cannot be shown', async (t) => {
  const views = [];
  const modelView = ({ url, name }) => {
    const view = { url, name, element: new FakeElement('div'), destroyed: 0, destroy: () => { view.destroyed += 1; } };
    view.loaded = new Promise((_resolve, reject) => { view.fail = (code) => reject(Object.assign(new Error('x'), { code })); });
    views.push(view);
    return view;
  };
  const { viewer, requests, settle, get } = await createViewer(t,
    (name) => file(name === 'note.txt' ? 'text/plain' : 'application/octet-stream'), { modelView });
  viewer.open({ items: list('a.stl', 'b.STL', 'note.txt'), index: 0 });
  await settle();
  assert.deepEqual([views[0].url, views[0].name], ['/api/files/content/p/a.stl', 'a.stl']);
  assert.deepEqual(requests[0], ['/api/files/content/p/a.stl', 'bytes=0-0'], 'the view loads the file itself');
  assert.deepEqual(get('stage').children, [views[0].element]);
  assert.deepEqual([get('open').hidden, get('source').hidden], [true, true]);

  get('dialog').emit('keydown', { key: 'ArrowRight' });
  await settle();
  assert.equal(views[0].destroyed, 1);
  views[0].fail('damaged');
  await settle();
  assert.deepEqual(get('stage').children, [views[1].element], 'a late failure is ignored');
  get('next').emit('click');
  await settle();
  assert.equal(get('open').hidden, false);

  for (const [code, message] of [['damaged', /damaged/], ['empty', /no model/], ['unsupported', /browser/], ['failed', /could not be shown/]]) {
    viewer.open({ items: list('a.stl'), index: 0 });
    await settle();
    views.at(-1).fail(code);
    await settle();
    const [, text, download] = get('stage').children[0].children;
    assert.match(text.textContent, message);
    assert.equal(download.download, 'a.stl');
  }
  viewer.open({ items: list('a.stl'), index: 0 });
  await settle();
  get('close').emit('click');
  assert.ok(views.every((view) => view.destroyed === 1));
});

test('an answer for a file that is no longer shown is ignored', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const { viewer, settle, get } = await createViewer(t, async (name) => {
    if (name === 'slow.png') await slow;
    return file('image/png');
  });
  viewer.open({ items: list('slow.png', 'b.png'), index: 0 });
  get('next').emit('click');
  await settle();
  release();
  await settle();
  assert.equal(get('stage').children[0].url, '/api/files/content/p/b.png?version=1');
});

test('changed text is replaced where it stands, and its end is followed', async (t) => {
  let answer = file('text/plain', 'one\n');
  const { viewer, settle, check, get } = await createViewer(t, () => answer.clone());
  viewer.open({ items: list('a.log'), index: 0 });
  await settle();
  const [text] = get('stage').children;
  Object.assign(text, { scrollHeight: 100, clientHeight: 40, scrollTop: 60 });
  await check();
  assert.deepEqual(text.children, [], 'an unchanged file is left alone');

  answer = file('text/plain', 'one\ntwo\n', undefined, '2');
  await check();
  assert.deepEqual(get('stage').children, [text]);
  assert.deepEqual(text.children, ['two\n'], 'added text leaves the rest and its selection alone');
  assert.equal(text.scrollTop, 100);
  text.scrollTop = 10;
  answer = file('text/plain', 'one\ntwo\nthree\n', 600 * 1024, '3');
  await check();
  assert.equal(text.scrollTop, 10);
  assert.match(text.preceding.textContent, /first 512 KiB of 600/);
  answer = file('text/plain', 'new', undefined, '4');
  await check();
  assert.deepEqual([text.textContent, text.scrollTop, text.preceding.hidden], ['new', 10, true]);
  assert.equal(get('changed').hidden, true);

  answer = new Response('', { status: 502 });
  await check();
  assert.equal(get('changed').hidden, true, 'a restarting server says nothing about the file');
  answer = new Response('{}', { status: 400 });
  await check();
  assert.deepEqual([get('changed').hidden, get('reload').hidden, text.textContent], [false, true, 'new']);
  answer = file('text/plain', 'back', undefined, '5');
  await check();
  assert.deepEqual([get('changed').hidden, text.textContent], [true, 'back']);
  answer = new Response(null, { status: 416, headers: { 'X-File-Version': '6' } });
  await check();
  assert.equal(get('stage').children[0].textContent, 'This file is empty.');
  answer = file('text/plain', 'again', undefined, '7');
  await check();
  assert.equal(get('stage').children[0].textContent, 'again');
});

test('other changed files are reloaded only on request, and the table looks after itself', async (t) => {
  let version = '1';
  const { viewer, images, requests, settle, check, get } = await createViewer(t, () => file('image/png', 'x', 1, version));
  viewer.open({ items: list('a.png', 'b.jsonl'), index: 0 });
  await settle();
  version = '2';
  await check();
  assert.deepEqual([get('changed').hidden, get('reload').hidden, images.length], [false, false, 1]);
  get('reload').emit('click');
  await settle();
  assert.equal(get('changed').hidden, true);
  assert.equal(get('stage').children[0].url, '/api/files/content/p/a.png?version=2');
  await check();
  assert.equal(get('changed').hidden, true);

  get('next').emit('click');
  await settle();
  const asked = requests.length;
  version = '3';
  await check();
  assert.equal(requests.length, asked);
});

test('the list follows its folder and keeps the open file', async (t) => {
  const { viewer, images, settle, check, get } = await createViewer(t, () => file('image/png'));
  let listed = list('a.png', 'b.png');
  viewer.open({ items: listed, index: 1, listItems: async () => [...listed] });
  await settle();
  const [, open] = get('list').children;
  const names = () => get('list').children.map((row) => row.title);
  listed = list('0.png', 'a.png', 'b.png', 'c.png');
  await check();
  assert.deepEqual(names(), ['0.png', 'a.png', 'b.png', 'c.png']);
  assert.equal(get('list').children[2], open, 'unchanged rows stay');
  assert.equal(get('position').textContent, '3 of 4');
  assert.equal(images.length, 1);

  listed = list('a.png', 'c.png');
  await check();
  assert.deepEqual(names(), ['a.png', 'c.png', 'b.png']);
  assert.equal(open.attributes['aria-current'], 'true');
  get('list').children[0].emit('click');
  await settle();
  await check();
  assert.deepEqual(names(), ['a.png', 'c.png']);
  assert.equal(get('title').textContent, 'a.png');
});
