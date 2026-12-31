'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { inflateRawSync } = require('node:zlib');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { WorkspaceFileStore, inlineType, UPLOAD_CHUNK_BYTES, STALE_PART_MS } = require('../workspace-file-store');
const { MAX_MARKDOWN_BYTES, readMarkdownPreview } = require('../markdown-preview');
const { MAX_JSONL_BYTES } = require('../jsonl-preview');
const { createWebTerminal, SESSION_TTL_MS } = require('../app');
const { authenticate, cookieHeader, createFakeOpenidClient, oidcServiceOptions } = require('./oidc-test-helpers');

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-terminal-uploads-'));
  const directory = path.join(root, 'workspace');
  await fs.mkdir(directory);
  await fs.mkdir(path.join(directory, 'project'));
  await fs.mkdir(path.join(directory, '.hidden'));
  await fs.mkdir(path.join(root, 'outside'));
  await fs.symlink(path.join(root, 'outside'), path.join(directory, 'escape'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, directory, store: new WorkspaceFileStore({ directory }) };
}

// Reads a ZIP without ZIP64 or a comment: the central directory gives names, methods, modes and offsets.
function readZip(buffer) {
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50);
  const entries = [];
  let offset = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < buffer.readUInt16LE(end + 10); index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + compressedSize);
    entries.push({ name, method, mode: buffer.readUInt32LE(offset + 38) >>> 16,
      data: method === 8 ? inflateRawSync(raw) : raw });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function archiveEntries(store, value, options = {}) {
  const { stream } = await store.archive(value, { signal: new AbortController().signal, ...options });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return readZip(Buffer.concat(chunks));
}

// File URLs carry the absolute path, one encoded component per segment.
function contentUrl(base, ...parts) {
  return `${base}/api/files/content/${path.join(...parts).split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;
}

function source(data, headers = {}) {
  const stream = Readable.from([data]);
  stream.headers = headers;
  return stream;
}

const signal = () => new AbortController().signal;
const identity = (filename, data) => ({ filename, size: Buffer.byteLength(data), lastModified: 1 });
const partials = async (directory) => (await fs.readdir(directory)).filter((name) => name.endsWith('.part'));

// Starts or resumes an upload and sends the rest of the file as one chunk.
async function storeUpload(store, data, filename, options = {}) {
  const upload = identity(filename, data);
  const { offset } = await store.begin(upload, { directory: options.directory });
  return store.append(source(Buffer.from(data).subarray(offset)), upload, { offset, signal: signal(), ...options });
}

test('browsing starts at the workspace, resolves relative paths there, and reaches any folder', async (t) => {
  const { directory, root, store } = await workspace(t);
  const start = await store.list();
  assert.equal(start.directory, directory);
  assert.deepEqual(start.directories.map(({ name }) => name), ['.hidden', 'project']);
  assert.equal((await store.list('project')).directory, path.join(directory, 'project'));
  for (const destination of ['../outside', 'escape', path.join(root, 'outside')]) {
    assert.equal((await store.list(destination)).directory, path.join(root, 'outside'), destination);
  }
  assert.equal((await store.list('/')).directory, '/');
  for (const destination of ['\0', ['project']]) {
    await assert.rejects(store.list(destination), { status: 400 });
  }
  await assert.rejects(store.list('missing'), { code: 'ENOENT' });
  const outside = await storeUpload(store, 'x', 'note', { directory: path.join(root, 'outside') });
  assert.equal(outside.path, path.join(root, 'outside', 'note'));
  assert.equal(await fs.readFile(outside.path, 'utf8'), 'x');
  for (const filename of ['../oops', 'a/b', 'a\\b', '.', '..', '', 'bad\nname', 'a'.repeat(256)]) {
    await assert.rejects(store.begin({ filename, size: 1, lastModified: 1 }, { directory: 'project' }), { status: 400 });
  }
  for (const upload of [{ filename: 'x', size: -1, lastModified: 1 }, { filename: 'x', size: 1, lastModified: 'now' }]) {
    await assert.rejects(store.begin(upload, { directory: 'project' }), { status: 400 });
  }
  const saved = await storeUpload(store, Buffer.from('héllo'), 'café image.txt', { directory: 'project' });
  assert.equal(saved.path, path.join(directory, 'project', 'café image.txt'));
  assert.equal(saved.bytes, 6);
  assert.equal(await fs.readFile(saved.path, 'utf8'), 'héllo');
  assert.equal((await fs.stat(saved.path)).mode & 0o777, 0o600);
  const empty = await storeUpload(store, Buffer.alloc(0), 'empty', { directory: 'project' });
  assert.equal(empty.bytes, 0);
  assert.equal((await fs.stat(empty.path)).size, 0);
});

test('the path of a file lists its folder and names the file', async (t) => {
  const { directory, root, store } = await workspace(t);
  const project = path.join(directory, 'project');
  await fs.writeFile(path.join(project, 'c2.log'), 'log');
  await fs.symlink(path.join(project, 'c2.log'), path.join(root, 'outside', 'link'));
  for (const target of ['project/c2.log', path.join(project, 'c2.log'), path.join(root, 'outside', 'link')]) {
    const listing = await store.list(target);
    assert.equal(listing.directory, project, target);
    assert.equal(listing.file, 'c2.log', target);
    const { version } = listing.files.find(({ name }) => name === 'c2.log');
    const opened = await store.openFile(path.join(project, 'c2.log'));
    await opened.handle.close();
    assert.equal(version, opened.version, 'lists and files name versions alike');
  }
  assert.equal((await store.list('project')).file, undefined);
  await assert.rejects(store.list('project/c2.log/child'), { code: 'ENOTDIR' });
  await assert.rejects(store.list('project/missing.log'), { code: 'ENOENT' });
  await assert.rejects(store.list('/dev/null'), { status: 400 });
});

test('leading ~ and ~/ resolve against the home directory without affecting literal names', async (t) => {
  const { directory, root, store: defaultStore } = await workspace(t);
  const home = path.join(root, 'home');
  const notes = path.join(home, 'notes');
  await fs.mkdir(notes, { recursive: true });
  await fs.mkdir(path.join(directory, '~other'));
  await fs.mkdir(path.join(directory, '~'));
  await fs.writeFile(path.join(home, 'home.txt'), 'home');
  await fs.writeFile(path.join(home, 'budget.jsonl'), '{"a":1}\n');
  await fs.writeFile(path.join(notes, 'note.txt'), 'note');
  await fs.writeFile(path.join(directory, 'project', '~'), 'literal');

  const store = new WorkspaceFileStore({ directory, home });
  for (const destination of ['~', '~/', '~///']) {
    assert.equal((await store.list(destination)).directory, home, destination);
  }
  for (const destination of ['~/notes', '~//notes', '~/notes/']) {
    assert.equal((await store.list(destination)).directory, notes, destination);
  }
  assert.equal((await store.list('~/../outside')).directory, path.join(root, 'outside'));
  assert.equal((await store.list('~other')).directory, path.join(directory, '~other'));
  assert.equal((await store.list('./~')).directory, path.join(directory, '~'));
  await assert.rejects(store.list('~/missing'), { code: 'ENOENT' });

  for (const target of ['~/home.txt', '~//home.txt']) {
    const file = await store.openFile(target);
    assert.equal(file.name, 'home.txt', target);
    await file.handle.close();
  }
  await assert.rejects(store.openFile('~/..'), { status: 400 });

  const jsonl = await store.openFile('~/budget.jsonl');
  await jsonl.handle.close();
  await store.replaceFile('~/budget.jsonl', { version: jsonl.version, data: Buffer.from('{"a":2}\n') });
  assert.equal(await fs.readFile(path.join(home, 'budget.jsonl'), 'utf8'), '{"a":2}\n');

  assert.deepEqual((await archiveEntries(store, '~/notes')).map((entry) => entry.name), ['notes/', 'notes/note.txt']);
  const uploaded = await storeUpload(store, 'hi', 'saved.txt', { directory: '~/notes' });
  assert.equal(uploaded.path, path.join(notes, 'saved.txt'));
  assert.equal(await fs.readFile(uploaded.path, 'utf8'), 'hi');

  // Without an explicit home option, ~ falls back to the workspace directory.
  assert.equal((await defaultStore.list('~')).directory, directory);
  assert.equal((await defaultStore.list('~/project')).directory, path.join(directory, 'project'));

  // Even when a regular file named ~ exists in the workspace, ~ and ~/ refer to home.
  const fileStore = new WorkspaceFileStore({ directory: path.join(directory, 'project'), home });
  await assert.rejects(fileStore.openFile('~'), { status: 400 });
  await assert.rejects(fileStore.openFile('~/'), { status: 400 });
  const literalFile = await fileStore.openFile('./~');
  assert.equal(literalFile.name, '~');
  await literalFile.handle.close();

  // Root home directory (/) expands without doubling slashes.
  const rootHomeStore = new WorkspaceFileStore({ directory, home: '/' });
  assert.equal((await rootHomeStore.list('~')).directory, '/');
  assert.equal((await rootHomeStore.list('~/')).directory, '/');
  assert.equal((await rootHomeStore.list(`~/${path.relative('/', home)}`)).directory, home);
  await assert.rejects(rootHomeStore.openFile('~'), { status: 400 });
});

test('chunks resume from the partial, enforce sizes, and keep received bytes after cancellation', async (t) => {
  const { directory } = await workspace(t);
  const store = new WorkspaceFileStore({ directory, maxBytes: 8 });
  const upload = identity('file', '12345678');
  await assert.rejects(store.begin(identity('big', '123456789'), {}), { status: 413, message: 'File exceeds the 8-byte limit.' });
  assert.deepEqual(await store.begin(upload, {}), { directory, offset: 0 });
  assert.deepEqual(await store.append(source('123'), upload, { offset: 0, signal: signal() }), { offset: 3 });
  assert.deepEqual(await store.begin(upload, {}), { directory, offset: 3 });
  await assert.rejects(store.append(source('x'), upload, { offset: 0, signal: signal() }), { status: 409, offset: 3 });
  await assert.rejects(store.append(source('x'), upload, { offset: 9, signal: signal() }), { status: 400 });
  await assert.rejects(store.append(source('456789', { 'content-length': '6' }), upload, { offset: 3, signal: signal() }),
    { status: 413 });
  await assert.rejects(store.append(source('456789'), upload, { offset: 3, signal: signal() }), { status: 413 });
  assert.equal((await store.begin(upload, {})).offset, 3);

  const abort = new AbortController();
  const stream = new PassThrough();
  const resumed = once(stream, 'resume');
  const appending = store.append(stream, upload, { offset: 3, signal: abort.signal });
  await resumed;
  await assert.rejects(store.append(source('4'), upload, { offset: 3, signal: signal() }), { status: 409 });
  await assert.rejects(store.discard(upload, {}), { status: 409 });
  stream.write('45');
  for (let attempt = 0; (await store.begin(upload, {})).offset < 5 && attempt < 200; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  abort.abort();
  await assert.rejects(appending, { name: 'AbortError' });
  assert.equal((await store.begin(upload, {})).offset, 5);

  await assert.rejects(store.append(source('678'), upload, { offset: 5, signal: signal(),
    beforePublish: () => { throw new Error('write refused'); } }), /write refused/);
  assert.equal((await store.begin(upload, {})).offset, 8);
  assert.deepEqual(await store.append(source(Buffer.alloc(0)), upload, { offset: 8, signal: signal() }),
    { path: path.join(directory, 'file'), bytes: 8 });
  assert.equal(await fs.readFile(path.join(directory, 'file'), 'utf8'), '12345678');
  assert.deepEqual(await partials(directory), []);
});

test('discarded and stale partials are removed', async (t) => {
  const { store, directory } = await workspace(t);
  const upload = identity('other', 'abc');
  await store.append(source('a'), upload, { offset: 0, signal: signal() });
  await store.discard(upload, {});
  await store.discard(upload, {});
  assert.deepEqual(await partials(directory), []);
  await store.append(source('a'), upload, { offset: 0, signal: signal() });
  const [part] = await partials(directory);
  assert.equal((await fs.stat(path.join(directory, part))).mode & 0o777, 0o600);
  assert.equal((await store.begin({ ...upload, lastModified: 2 }, {})).offset, 0, 'a changed file starts over');
  const old = new Date(Date.now() - STALE_PART_MS - 1000);
  await fs.utimes(path.join(directory, part), old, old);
  assert.equal((await store.begin(upload, {})).offset, 0);
  assert.deepEqual(await partials(directory), []);
});

test('concurrent uploads publish atomically and never overwrite files or symlinks', async (t) => {
  const { store, directory } = await workspace(t);
  const save = (data) => storeUpload(store, data, 'same');
  const outcomes = await Promise.allSettled([save('first'), save('second')]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
  assert.ok(['first', 'second'].includes(await fs.readFile(path.join(directory, 'same'), 'utf8')));
  await fs.symlink('same', path.join(directory, 'link'));
  await assert.rejects(storeUpload(store, 'replace', 'link'), { status: 409 });
  assert.equal((await fs.lstat(path.join(directory, 'link'))).isSymbolicLink(), true);
  assert.equal((await fs.readdir(directory)).some((name) => name.endsWith('.part')), false);
});

test('swapping the destination for a symlink cannot redirect an upload', async (t) => {
  const { store, directory, root } = await workspace(t);
  await assert.rejects(storeUpload(store, 'data', 'file', { directory: 'project',
    beforePublish: async () => {
      await fs.rename(path.join(directory, 'project'), path.join(root, 'moved'));
      await fs.symlink(path.join(root, 'outside'), path.join(directory, 'project'));
    } }), { status: 409 });
  assert.deepEqual(await fs.readdir(path.join(root, 'outside')), []);
  assert.deepEqual(await fs.readdir(path.join(root, 'moved')), []);
});

test('listings include folders and regular files only, with modification times and file sizes', async (t) => {
  const { directory, store } = await workspace(t);
  await fs.writeFile(path.join(directory, 'b.txt'), 'bb');
  await fs.writeFile(path.join(directory, '.env'), 'a');
  await fs.symlink('b.txt', path.join(directory, 'link.txt'));
  const { files, directories } = await store.list();
  assert.deepEqual(directories, await Promise.all(['.hidden', 'project'].map(async (name) => (
    { name, modified: (await fs.stat(path.join(directory, name))).mtimeMs }))));
  assert.deepEqual(files.map(({ name, size }) => ({ name, size })), [{ name: '.env', size: 1 }, { name: 'b.txt', size: 2 }]);
  assert.equal(files[1].modified, (await fs.stat(path.join(directory, 'b.txt'))).mtimeMs);
});

test('only allowlisted images, PDFs and UTF-8 text have an inline type', () => {
  const binary = Buffer.from([0x89, 0x50, 0x00, 0xff]);
  assert.equal(inlineType('a.PNG', binary), 'image/png');
  assert.equal(inlineType('a.jpeg', binary), 'image/jpeg');
  assert.equal(inlineType('a.svg', Buffer.from('<svg/>')), 'image/svg+xml');
  assert.equal(inlineType('a.pdf', binary), 'application/pdf');
  assert.equal(inlineType('a.mp3', binary), 'audio/mpeg');
  assert.equal(inlineType('a.MP4', binary), 'video/mp4');
  for (const name of ['page.html', 'script.js', 'Dockerfile', 'notes.md', 'empty']) {
    assert.equal(inlineType(name, Buffer.from(name === 'empty' ? '' : '<script>héllo</script>')), 'text/plain; charset=utf-8');
  }
  assert.equal(inlineType('archive.zip', binary), null);
  assert.equal(inlineType('latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9])), null);
  const sample = Buffer.concat([Buffer.alloc(8 * 1024 - 1, 0x61), Buffer.from('é')]).subarray(0, 8 * 1024);
  assert.equal(inlineType('long.txt', sample), 'text/plain; charset=utf-8');
});

test('files open by relative or absolute path, only as regular files', async (t) => {
  const { directory, root, store } = await workspace(t);
  await fs.writeFile(path.join(directory, 'project', 'a.txt'), 'hello');
  await fs.writeFile(path.join(root, 'outside', 'secret'), 'secret');
  await fs.symlink('a.txt', path.join(directory, 'project', 'link'));
  await fs.symlink(path.join(root, 'outside', 'secret'), path.join(directory, 'leak'));
  for (const value of ['project/a.txt', path.join(directory, 'project', 'a.txt')]) {
    const file = await store.openFile(value);
    assert.deepEqual({ name: file.name, size: file.size, type: file.type },
      { name: 'a.txt', size: 5, type: 'text/plain; charset=utf-8' });
    await file.handle.close();
  }
  for (const value of ['../outside/secret', 'escape/secret', path.join(root, 'outside', 'secret')]) {
    const file = await store.openFile(value);
    assert.equal(file.name, 'secret', value);
    await file.handle.close();
  }
  for (const value of ['leak', 'project/link', 'project', '', '.', 'a\0b',
    ['project/a.txt'], undefined]) {
    await assert.rejects(store.openFile(value), `${value}`);
  }
  await assert.rejects(store.openFile('project/missing'), { code: 'ENOENT' });
});

test('folders archive as ZIPs of regular files and directories without following symlinks', async (t) => {
  const { directory, root, store } = await workspace(t);
  const project = path.join(directory, 'project');
  const text = 'compressible '.repeat(200);
  await fs.mkdir(path.join(project, 'src', 'empty'), { recursive: true });
  await fs.mkdir(path.join(project, '.git'));
  await fs.writeFile(path.join(project, '.git', 'HEAD'), 'ref');
  await fs.writeFile(path.join(project, '.env'), 'SECRET=1');
  await fs.writeFile(path.join(project, 'notes.txt'), text);
  await fs.writeFile(path.join(project, 'src', 'café.jpg'), 'jpeg');
  await fs.writeFile(path.join(project, 'src', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await fs.writeFile(path.join(project, 'back\\slash'), 'b');
  await fs.writeFile(path.join(root, 'outside', 'secret'), 'secret');
  await fs.symlink(path.join(root, 'outside', 'secret'), path.join(project, 'leak'));
  await fs.symlink(path.join(root, 'outside'), path.join(project, 'outside-dir'));
  await promisify(execFile)('mkfifo', [path.join(project, 'pipe')]);

  const entries = await archiveEntries(store, 'project');
  assert.deepEqual(entries.map((entry) => entry.name), [
    'project/', 'project/back_slash', 'project/notes.txt', 'project/src/', 'project/src/café.jpg',
    'project/src/empty/', 'project/src/run.sh',
  ]);
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
  assert.equal(byName['project/notes.txt'].method, 8);
  assert.equal(byName['project/notes.txt'].data.toString(), text);
  assert.equal(byName['project/src/café.jpg'].method, 0);
  assert.equal(byName['project/src/café.jpg'].data.toString(), 'jpeg');
  assert.equal(byName['project/src/run.sh'].mode & 0o777, 0o755);
  assert.equal(byName['project/src/'].mode & 0o170000, 0o040000);

  const hidden = (await archiveEntries(store, path.join(directory, 'project'), { includeHidden: true }))
    .map((entry) => entry.name);
  for (const name of ['project/.env', 'project/.git/', 'project/.git/HEAD']) assert.ok(hidden.includes(name), name);
  assert.equal((await archiveEntries(store, '')).at(0).name, 'workspace/');

  for (const value of ['../outside', 'escape']) {
    assert.deepEqual((await archiveEntries(store, value)).map((entry) => entry.name), ['outside/', 'outside/secret'], value);
  }
  for (const value of ['a\0b', ['project']]) {
    await assert.rejects(store.archive(value, { signal: new AbortController().signal }), `${value}`);
  }
  const abort = new AbortController();
  const { stream } = await store.archive('project', { signal: abort.signal });
  abort.abort();
  await assert.rejects(once(stream, 'data'));
  assert.equal(stream.destroyed, true);
});

async function serviceFixture(t, options = {}) {
  const fixture = await workspace(t);
  let clock = Date.now();
  const openidClient = createFakeOpenidClient();
  const service = createWebTerminal(oidcServiceOptions({ openidClient,
    terminalWorkdir: fixture.directory, terminalHome: fixture.directory,
    sessionManager: { shutdown: async () => {} }, now: () => clock, ...options,
  }));
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const { cookies, csrfToken } = await authenticate(base, openidClient);
  const headers = { Cookie: cookieHeader(cookies), 'CSRF-Token': csrfToken, 'Content-Type': 'application/octet-stream' };
  return { ...fixture, service, base, headers, advance: (ms) => { clock += ms; } };
}

const uploadUrl = (base, query) => `${base}/api/uploads?${new URLSearchParams(query)}`;

function beginUpload(base, headers, body) {
  return fetch(`${base}/api/uploads`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
}

// Starts or resumes an upload through the API and sends the rest of the file as one chunk.
async function apiUpload(base, headers, { directory = '', filename, data }) {
  const upload = identity(filename, data);
  const begin = await beginUpload(base, headers, { ...upload, directory });
  if (begin.status !== 200) return begin;
  const { directory: resolved, offset } = await begin.json();
  return fetch(uploadUrl(base, { ...upload, directory: resolved, offset }), { method: 'PUT', headers,
    body: Buffer.from(data).subarray(offset) });
}

test('upload API enforces authentication, CSRF, MIME type and filename conflicts', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const url = uploadUrl(base, { directory: 'project', filename: 'file.json', size: 13, lastModified: 1, offset: 0 });
  assert.equal((await fetch(`${base}/api/files`)).status, 401);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await fetch(url, { method, body: method === 'DELETE' ? undefined : 'x' })).status, 401, method);
    assert.equal((await fetch(url, { method, headers: { Cookie: headers.Cookie } })).status, 403, method);
  }
  assert.equal((await fetch(url, { method: 'PUT', body: 'x', headers: { ...headers, 'Content-Type': 'application/json' } })).status, 415);
  const listing = await fetch(`${base}/api/files?path=project`, { headers });
  assert.equal(listing.status, 200);
  assert.equal(listing.headers.get('cache-control'), 'no-store');
  const missing = await fetch(`${base}/api/files?path=missing.log`, { headers });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: 'This path does not exist.' });
  const upload = await apiUpload(base, headers, { directory: 'project', filename: 'file.json', data: '{"test":true}' });
  assert.equal(upload.status, 201);
  assert.equal(upload.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await upload.json(), { path: path.join(directory, 'project', 'file.json'), bytes: 13 });
  const replace = await apiUpload(base, headers, { directory: 'project', filename: 'file.json', data: 'replace' });
  assert.equal(replace.status, 409);
  assert.deepEqual(await replace.json(), { error: 'A file with this name already exists. Rename it and retry.' });
  assert.equal(await fs.readFile(path.join(directory, 'project', 'file.json'), 'utf8'), '{"test":true}');
  assert.equal((await fetch(`${base}/static/project/file.json`, { headers })).status, 404);
  assert.equal((await apiUpload(base, headers, { directory: 'missing', filename: 'bad', data: 'x' })).status, 400);
  assert.equal((await beginUpload(base, headers, { directory: 'project', filename: 'a/b', size: 1, lastModified: 1 })).status, 400);
});

test('opening Files lists the selected terminal session’s current directory', async (t) => {
  const directories = new Map();
  const { base, headers, directory, root } = await serviceFixture(t, {
    sessionManager: { getSessionDirectory: (id) => directories.get(id), shutdown: async () => {} },
  });
  const project = path.join(directory, 'project');
  const outside = path.join(root, 'outside');
  const first = '00000001';
  const second = '00000002';
  directories.set(first, project);
  directories.set(second, outside);
  const filesUrl = `${base}/api/files`;
  const list = async (query = {}) => {
    const response = await fetch(`${filesUrl}?${new URLSearchParams(query)}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()).directory;
  };

  assert.equal((await fetch(`${filesUrl}?session=${first}`)).status, 401);
  assert.equal((await fetch(`${filesUrl}?session=invalid`, { headers })).status, 400);
  assert.equal(await list({ session: first }), project);
  assert.equal(await list({ session: second }), outside);
  directories.set(first, path.join(directory, '.hidden'));
  assert.equal(await list({ session: first }), path.join(directory, '.hidden'));
  assert.equal(await list({ session: first, path: 'project' }), project);
  await fs.rmdir(directories.get(first));
  assert.equal(await list({ session: first }), directory);
  directories.delete(second);
  assert.equal(await list({ session: second }), directory);
  assert.equal(await list(), directory);
});

test('file, archive, and upload APIs resolve ~ and ~/ against TERMINAL_HOME', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'web-terminal-home-'));
  const notes = path.join(home, 'notes');
  await fs.mkdir(notes);
  await fs.writeFile(path.join(notes, 'a.txt'), 'hello');
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const { base, headers, directory } = await serviceFixture(t, { terminalHome: home });
  const list = (requestedPath) => fetch(
    `${base}/api/files${requestedPath === undefined ? '' : `?${new URLSearchParams({ path: requestedPath })}`}`,
    { headers },
  );

  assert.equal((await (await list()).json()).directory, directory);
  assert.equal((await (await list('~')).json()).directory, home);
  assert.equal((await (await list('~/')).json()).directory, home);
  const notesResponse = await (await list('~/notes')).json();
  assert.equal(notesResponse.directory, notes);
  assert.deepEqual(notesResponse.files.map((file) => file.name), ['a.txt']);

  const missing = await list('~/missing');
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: 'This path does not exist.' });

  const archive = await fetch(`${base}/api/files/archive?${new URLSearchParams({ path: '~/notes' })}`,
    { headers: { Cookie: headers.Cookie } });
  assert.equal(archive.status, 200);
  assert.deepEqual(readZip(Buffer.from(await archive.arrayBuffer())).map((entry) => entry.name),
    ['notes/', 'notes/a.txt']);

  const upload = await apiUpload(base, headers, { directory: '~/notes', filename: 'uploaded.txt', data: 'ok' });
  assert.equal(upload.status, 201);
  assert.deepEqual(await upload.json(), { path: path.join(notes, 'uploaded.txt'), bytes: 2 });
  assert.equal(await fs.readFile(path.join(notes, 'uploaded.txt'), 'utf8'), 'ok');
});

test('upload limit defaults to 100 MiB and rejects invalid overrides', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  assert.equal((await fetch(`${base}/api/uploads`)).status, 401);
  const config = await fetch(`${base}/api/uploads`, { headers });
  assert.equal(config.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await config.json(), { maxBytes: 100 * 1024 * 1024, chunkBytes: UPLOAD_CHUNK_BYTES });
  for (const uploadLimitMib of ['0', '-1', '1.5', '10MB', '99999999999']) {
    assert.throws(() => createWebTerminal(oidcServiceOptions({ terminalWorkdir: directory, terminalHome: directory,
      uploadLimitMib })), /UPLOAD_LIMIT_MIB must be a positive whole number of MiB/, uploadLimitMib);
  }
});

test('chunked API enforces the configured limit and chunk boundaries without Content-Length', async (t) => {
  const { base, headers, directory } = await serviceFixture(t, { uploadLimitMib: '9' });
  const maxBytes = 9 * 1024 * 1024;
  assert.deepEqual(await (await fetch(`${base}/api/uploads`, { headers })).json(), { maxBytes, chunkBytes: UPLOAD_CHUNK_BYTES });
  const tooBig = await beginUpload(base, headers, { filename: 'too-big', size: maxBytes + 1, lastModified: 1 });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(await tooBig.json(), { error: 'File exceeds the 9 MiB limit.' });
  const data = Buffer.alloc(maxBytes, 42);
  const upload = { filename: 'big', size: maxBytes, lastModified: 1, directory };
  const put = (offset, body) => fetch(uploadUrl(base, { ...upload, offset }), {
    method: 'PUT', headers, body: Readable.from([body]), duplex: 'half',
  });
  const first = await put(0, data.subarray(0, UPLOAD_CHUNK_BYTES));
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { offset: UPLOAD_CHUNK_BYTES });
  const mismatch = await put(0, data.subarray(0, 1));
  assert.equal(mismatch.status, 409);
  assert.deepEqual(await mismatch.json(), { error: 'The upload position changed.', offset: UPLOAD_CHUNK_BYTES });
  const overflow = await put(UPLOAD_CHUNK_BYTES, Buffer.alloc(maxBytes - UPLOAD_CHUNK_BYTES + 1));
  assert.equal(overflow.status, 413);
  await overflow.text();
  const last = await put(UPLOAD_CHUNK_BYTES, data.subarray(UPLOAD_CHUNK_BYTES));
  assert.equal(last.status, 201);
  await last.text();
  assert.deepEqual(await fs.readFile(path.join(directory, 'big')), data);
  assert.deepEqual(await partials(directory), []);
});

const SLOW_UPLOAD_SIZE = 10;

async function startSlowUpload(base, headers, filename, size = SLOW_UPLOAD_SIZE) {
  const request = http.request(uploadUrl(base, { filename, size, lastModified: 1, offset: 0 }), { method: 'PUT', headers });
  const response = new Promise((resolve, reject) => {
    request.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    request.on('error', reject);
  });
  request.write('partial');
  return { request, response };
}

async function partialSize(directory) {
  const [part] = await partials(directory);
  return part ? (await fs.stat(path.join(directory, part))).size : 0;
}

async function waitForPartial(directory, bytes = 'partial'.length) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await partialSize(directory) >= bytes) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('upload did not start');
}

const resumeSlowUpload = (base, headers, filename, rest) => fetch(uploadUrl(base, {
  filename, size: SLOW_UPLOAD_SIZE, lastModified: 1, offset: 'partial'.length,
}), { method: 'PUT', headers, body: rest });

test('a newer chunk replaces a stalled one; expiry and logout stop uploads but keep their partials', async (t) => {
  const { base, headers, directory, advance } = await serviceFixture(t);
  const stalled = await startSlowUpload(base, headers, 'stalled');
  await waitForPartial(directory);
  const resumed = await resumeSlowUpload(base, headers, 'stalled', 'abc');
  assert.equal(resumed.status, 201);
  assert.equal(await stalled.response, 409);
  stalled.request.destroy();
  assert.equal(await fs.readFile(path.join(directory, 'stalled'), 'utf8'), 'partialabc');

  const slow = await startSlowUpload(base, headers, 'expired');
  await waitForPartial(directory);
  advance(SESSION_TTL_MS);
  slow.request.end('abc');
  assert.equal(await slow.response, 401);
  await assert.rejects(fs.stat(path.join(directory, 'expired')), { code: 'ENOENT' });
  assert.equal(await partialSize(directory), SLOW_UPLOAD_SIZE, 'the complete partial publishes after login');

  const fresh = await serviceFixture(t);
  const logoutUpload = await startSlowUpload(fresh.base, fresh.headers, 'logged-out');
  await waitForPartial(fresh.directory);
  const logout = await fetch(`${fresh.base}/logout`, { method: 'POST', headers: fresh.headers });
  assert.equal(logout.status, 200);
  assert.equal(await logoutUpload.response, 409);
  logoutUpload.request.end();
  await assert.rejects(fs.stat(path.join(fresh.directory, 'logged-out')), { code: 'ENOENT' });
});

test('graceful shutdown stops uploads and keeps partials for resumption', async (t) => {
  const { base, headers, directory, service } = await serviceFixture(t);
  const slow = await startSlowUpload(base, headers, 'stopped');
  await waitForPartial(directory);
  const stopping = service.stop();
  assert.equal(await slow.response, 409);
  slow.request.end();
  await stopping;
  assert.equal(await partialSize(directory), 'partial'.length);
});

test('a disconnected chunk keeps its received bytes and the upload resumes from them', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const slow = await startSlowUpload(base, headers, 'disconnected');
  const disconnected = assert.rejects(slow.response, { code: 'ECONNRESET' });
  await waitForPartial(directory);
  slow.request.destroy();
  await disconnected;
  let begin;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    begin = await (await beginUpload(base, headers, { filename: 'disconnected', size: SLOW_UPLOAD_SIZE, lastModified: 1 })).json();
    if (begin.offset === 'partial'.length) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(begin, { directory, offset: 'partial'.length });
  assert.equal((await resumeSlowUpload(base, headers, 'disconnected', 'abc')).status, 201);
  assert.equal(await fs.readFile(path.join(directory, 'disconnected'), 'utf8'), 'partialabc');
  const removed = identity('removed', 'abc');
  await fetch(uploadUrl(base, { ...removed, offset: 0 }), { method: 'PUT', headers, body: 'a' });
  assert.equal((await fetch(uploadUrl(base, removed), { method: 'DELETE', headers })).status, 204);
  assert.deepEqual(await partials(directory), []);
});

test('file content is served inline only as inert types and otherwise as an attachment', async (t) => {
  const { base, headers, directory, root } = await serviceFixture(t);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const text = 'compressible '.repeat(2000);
  await fs.writeFile(path.join(directory, 'project', 'image.png'), png);
  await fs.writeFile(path.join(directory, 'project', 'drawing.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await fs.writeFile(path.join(directory, 'project', 'page.html'), '<script>alert(1)</script>');
  await fs.writeFile(path.join(directory, 'project', 'doc.pdf'), '%PDF-1.7');
  await fs.writeFile(path.join(directory, 'project', 'model.stl'), Buffer.alloc(84));
  await fs.writeFile(path.join(directory, 'project', 'data.bin'), png);
  await fs.writeFile(path.join(directory, 'project', "café (1)'s.txt"), text);
  await fs.writeFile(path.join(directory, 'project', 'empty'), '');
  await fs.writeFile(path.join(root, 'outside', 'secret'), 'secret');
  await fs.symlink(path.join(root, 'outside', 'secret'), path.join(directory, 'project', 'leak'));
  const get = (name, extra = '') => fetch(`${contentUrl(base, directory, 'project', name)}${extra}`,
    { headers: { Cookie: headers.Cookie, 'Accept-Encoding': 'gzip' } });

  assert.equal((await fetch(contentUrl(base, directory, 'project', 'image.png'))).status, 401);
  assert.equal((await get('missing')).status, 400);
  assert.equal((await get('leak')).status, 400);
  assert.equal((await fetch(contentUrl(base, directory, 'project'), { headers })).status, 400);
  assert.equal(await (await fetch(contentUrl(base, root, 'outside', 'secret'), { headers })).text(), 'secret');

  const image = await get('image.png');
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('content-disposition'), "inline; filename*=UTF-8''image.png");
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(image.headers.get('cache-control'), 'private, no-cache, no-transform');
  assert.match(image.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  const svg = await get('drawing.svg');
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  assert.match(svg.headers.get('content-security-policy'), /^sandbox;/);

  const html = await get('page.html');
  assert.equal(html.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(html.headers.get('content-security-policy'), /^sandbox;/);
  assert.equal(await html.text(), '<script>alert(1)</script>');

  const pdf = await get('doc.pdf');
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition'), /^inline;/);
  assert.doesNotMatch(pdf.headers.get('content-security-policy'), /sandbox/);

  const model = await get('model.stl');
  assert.equal(model.headers.get('content-type'), 'application/octet-stream');
  assert.match(model.headers.get('content-disposition'), /^attachment;/);

  const binary = await get('data.bin');
  assert.equal(binary.headers.get('content-type'), 'application/octet-stream');
  assert.match(binary.headers.get('content-disposition'), /^attachment;/);

  const download = await get("café (1)'s.txt", '?download=1');
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.headers.get('content-disposition'),
    "attachment; filename*=UTF-8''caf%C3%A9%20%281%29%27s.txt");
  assert.equal(download.headers.get('content-encoding'), null);
  assert.equal(download.headers.get('content-length'), String(Buffer.byteLength(text)));
  assert.equal(download.headers.get('x-file-size'), String(Buffer.byteLength(text)));
  assert.equal(await download.text(), text);

  const range = (value) => fetch(contentUrl(base, directory, 'project', 'image.png'),
    { headers: { Cookie: headers.Cookie, Range: value } });
  const partial = await range('bytes=1-3');
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 1-3/6');
  assert.equal(partial.headers.get('content-length'), '3');
  assert.equal(partial.headers.get('x-file-size'), '6', 'the size of the whole file');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), png.subarray(1, 4));
  const unsatisfiable = await range('bytes=10-');
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */6');
  assert.equal(image.headers.get('accept-ranges'), 'bytes');

  // Browsers keep files and ask whether they are still the same.
  assert.equal(download.headers.get('cache-control'), 'no-store, no-transform');
  const etag = image.headers.get('etag');
  const ask = (extra, cookie = headers.Cookie) => fetch(contentUrl(base, directory, 'project', 'image.png'), { headers: { Cookie: cookie, ...extra } });
  // Not with fetch, which adds a header that asks for the whole file again.
  const unchanged = await new Promise((resolve, reject) => {
    http.get(contentUrl(base, directory, 'project', 'image.png'), { headers: { Cookie: headers.Cookie, 'If-None-Match': etag } },
      (response) => resolve(response.resume())).on('error', reject);
  });
  assert.equal(unchanged.statusCode, 304);
  assert.equal(unchanged.headers.etag, etag);
  assert.match(unchanged.headers['content-security-policy'], /^sandbox;/);
  assert.equal((await ask({ 'If-None-Match': etag }, '')).status, 401);
  assert.equal((await ask({ Range: 'bytes=1-3', 'If-Range': etag })).status, 206);
  await fs.writeFile(path.join(directory, 'project', 'image.png'), Buffer.concat([png, png]));
  const changed = await ask({ 'If-None-Match': etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
  const whole = await ask({ Range: 'bytes=1-3', 'If-Range': etag });
  assert.equal(whole.status, 200, 'a part of the new file does not fit those of the old one');
  assert.equal((await whole.arrayBuffer()).byteLength, 12);

  const empty = await get('empty');
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('content-length'), '0');
  assert.equal(await empty.text(), '');
});

test('Markdown preview renders document navigation and keeps raw bytes available', async (t) => {
  const { base, headers, directory, advance } = await serviceFixture(t);
  const project = path.join(directory, 'project');
  const name = 'Café & "notes"#?.MD';
  const file = contentUrl(base, project, name);
  const previewUrl = file + '?view=markdown';
  const source = [
    '# Project guide',
    '',
    '[Jump](#über-code) [Read more](<guide café.MARKDOWN#next>) [Source file](../notes.txt?view=markdown)',
    '[Absolute file](' + directory + '/notes.txt) [Website](https://example.com/docs)',
    '',
    '## Über `code`',
    '',
    '## Über `code`',
    '',
    '![Local graphic](<assets/plot%23%3F.png>) ![Remote graphic](https://example.com/remote.png)',
    '',
    '| Name | Value |',
    '| ---- | ----: |',
    '| Item |    42 |',
    '',
    '```js',
    '  const value = 42;',
    '```',
    '',
    '- [ ] open **task**',
    '- [x] done',
    '- [link] text',
    '',
    'Bare https://example.com/bare and notes.md',
    '',
    '<b>literal HTML</b> [Unsafe](javascript:noop) [Network path](//example.com/docs)',
  ].join('\n');
  await fs.writeFile(path.join(project, name), source);
  await fs.writeFile(path.join(project, 'guide café.MARKDOWN'), '# Next');
  await fs.writeFile(path.join(directory, 'notes.txt'), 'notes');
  await fs.mkdir(path.join(project, 'assets'));
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  await fs.writeFile(path.join(project, 'assets', 'plot#?.png'), image);

  const anonymous = await fetch(previewUrl, { redirect: 'manual' });
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), '/');
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');

  const preview = await fetch(previewUrl, { headers });
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-type'), /^text\/html/);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.equal(preview.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  assert.match(preview.headers.get('content-security-policy'), /^sandbox allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox;/);
  assert.match(preview.headers.get('content-security-policy'), /script-src 'none'/);
  const html = await preview.text();
  assert.match(html, /<title>Café &amp; &quot;notes&quot;#\?\.MD — Terminal<\/title>/);
  assert.match(html, /<h1 id="md-project-guide">Project guide<\/h1>/);
  assert.match(html, /<h2 id="md-über-code">Über <code>code<\/code><\/h2>/);
  assert.match(html, /<h2 id="md-über-code-1">Über <code>code<\/code><\/h2>/);
  assert.match(html, /<a href="#md-%C3%BCber-code">Jump<\/a>/);
  assert.match(html, /guide%20caf%C3%A9\.MARKDOWN\?view=markdown#md-next">/);
  assert.match(html, /<a href="[^"]+\/notes\.txt" target="_blank" rel="noopener">Source file<\/a>/);
  assert.match(html, /<a href="[^"]+\/notes\.txt" target="_blank" rel="noopener">Absolute file<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener">Website<\/a>/);
  assert.match(html, /<img src="[^"]+\/assets\/plot%23%3F\.png" alt="Local graphic"/);
  assert.match(html, /Remote graphic/);
  assert.match(html, /<li class="markdown-task"><input type="checkbox" disabled> open <strong>task<\/strong><\/li>/);
  assert.match(html, /<li class="markdown-task"><input type="checkbox" disabled checked> done<\/li>/);
  assert.match(html, /<li>\[link\] text<\/li>/);
  assert.match(html, /Bare <a href="https:\/\/example\.com\/bare" target="_blank" rel="noopener">https:\/\/example\.com\/bare<\/a> and notes\.md/);
  assert.match(html, /<div class="markdown-table"[^>]+ tabindex="0"><table>/);
  assert.match(html, /<pre><code class="language-js">  const value = 42;/);
  assert.match(html, /&lt;b&gt;literal HTML&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>|href="(?:javascript:|\/\/)|src="https?:/);
  assert.match(html, /<span>View source<\/span><\/a>/);
  assert.match(html, /\?download=1" title="Download" download>.*<span>Download<\/span><\/a>/);

  const linked = await fetch(contentUrl(base, project, 'guide café.MARKDOWN') + '?view=markdown', { headers });
  assert.match(await linked.text(), /<h1 id="md-next">Next<\/h1>/);
  const framed = await (await fetch(previewUrl, { headers: { ...headers, 'Sec-Fetch-Dest': 'iframe' } })).text();
  assert.match(framed, /<h1 id="md-project-guide">/);
  assert.doesNotMatch(framed, /<header|<symbol/);
  const graphic = await fetch(contentUrl(base, project, 'assets', 'plot#?.png'), { headers });
  assert.equal(graphic.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await graphic.arrayBuffer()), image);
  const raw = await fetch(file, { headers });
  assert.equal(raw.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await raw.text(), source);
  const download = await fetch(previewUrl + '&download=1', { headers });
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(source));

  advance(SESSION_TTL_MS);
  assert.equal((await fetch(previewUrl, { headers, redirect: 'manual' })).status, 302);
});

test('HTML files open as pages that are cut off from the app and the network', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const source = '<!doctype html><script>document.title = "é"</script>';
  await fs.writeFile(path.join(directory, 'page.html'), source);
  await fs.writeFile(path.join(directory, 'binary.htm'), Buffer.from([0, 1]));
  await fs.writeFile(path.join(directory, 'notes.txt'), source);
  const get = (name, extra = '') => fetch(contentUrl(base, directory, name) + '?view=html' + extra, { headers, redirect: 'manual' });

  const page = await get('page.html');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('cache-control'), 'private, no-cache, no-transform');
  assert.equal(page.headers.get('content-security-policy'), [
    'sandbox allow-scripts allow-forms', "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'",
    "style-src 'unsafe-inline'", 'img-src data: blob:', 'media-src data: blob:', 'font-src data:',
    "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'",
  ].join('; '));
  assert.equal(await page.text(), source);

  const download = await get('page.html', '&download=1');
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  for (const [name, status, message] of [
    ['notes.txt', 415, /Choose an \.html or \.htm file/],
    ['binary.htm', 415, /not valid UTF-8 HTML/],
    ['missing.html', 404, /This file is unavailable/],
  ]) {
    const response = await get(name);
    assert.equal(response.status, status, name);
    assert.match(response.headers.get('content-security-policy'), /script-src 'none'/, name);
    assert.match(await response.text(), message, name);
  }
  const anonymous = await fetch(contentUrl(base, directory, 'page.html') + '?view=html', { redirect: 'manual' });
  assert.equal(anonymous.status, 302);
});

test('the app frames only its files, and nothing frames the app', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const ancestors = async (url) => {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200, url);
    return /frame-ancestors ([^;]+)/.exec(response.headers.get('content-security-policy'))?.[1];
  };
  for (const [name, view] of [['a.png'], ['a.txt'], ['a.md', 'markdown'], ['a.html', 'html'], ['a.jsonl', 'jsonl']]) {
    await fs.writeFile(path.join(directory, name), '{}');
    assert.equal(await ancestors(contentUrl(base, directory, name) + (view ? `?view=${view}` : '')), "'self'", name);
  }
  assert.equal(await ancestors(`${base}/terminal`), "'none'");
  // The app shows PDFs itself.
  await fs.writeFile(path.join(directory, 'a.pdf'), '%PDF-1.7');
  assert.equal(await ancestors(contentUrl(base, directory, 'a.pdf')), "'none'");
});

test('PDF.js and its data are served to signed-in users only', async (t) => {
  const { base, headers } = await serviceFixture(t);
  for (const [name, type] of [
    ['pdf.mjs', 'text/javascript'], ['pdf.worker.mjs', 'text/javascript'], ['pdf_viewer.mjs', 'text/javascript'],
    ['pdf_viewer.css', 'text/css'], ['wasm/openjpeg.wasm', 'application/wasm'], ['cmaps/UniJIS-UTF16-H.bcmap', 'application/octet-stream'],
    ['standard_fonts/LiberationSans-Regular.ttf', 'font/ttf'], ['images/annotation-note.svg', 'image/svg+xml'],
    ['iccs/CGATS001Compat-v2-micro.icc', 'application/'],
  ]) {
    const url = `${base}/vendor/pdfjs/${name}`;
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200, name);
    assert.ok(response.headers.get('content-type').startsWith(type), `${name}: ${response.headers.get('content-type')}`);
    // Only the worker may compile WebAssembly.
    assert.equal(response.headers.get('content-security-policy').includes('wasm-unsafe-eval'), name === 'pdf.worker.mjs', name);
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 302, name);
  }
  assert.equal((await fetch(`${base}/vendor/pdfjs/wasm/%2e%2e/package.json`, { headers })).status, 404);
});

test('Three.js is served to signed-in users only, and its controls find it', async (t) => {
  const { base, headers } = await serviceFixture(t);
  for (const name of ['three.module.js', 'three.core.js', 'OrbitControls.js']) {
    const url = `${base}/vendor/three/${name}`;
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type'), /^text\/javascript/, name);
    const imports = [...(await response.text()).matchAll(/^(?:import|export|\}).* from '([^']+)';/gm)].map(([, source]) => source);
    const expected = { 'three.module.js': './three.core.js', 'OrbitControls.js': './three.module.js' }[name];
    assert.deepEqual([...new Set(imports)], expected ? [expected] : [], name);
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 302, name);
  }
});

test('Markdown preview renders math and Mermaid diagrams without scripts', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const source = [
    'Inline $a^2$ and broken $\\frac{$ math.',
    '',
    '$$\\frac{1}{2}$$',
    '',
    '**Bold label**',
    '',
    '**Lead:** text',
    '',
    '```mermaid',
    'flowchart LR',
    '  A["<img src=x> & Label"] -.-> B',
    '```',
    '',
    '```mermaid',
    'graph TD; Start-->Check{Ok?}; Check-->|yes|Done["a--b; c"]; Check-.->Start;',
    '```',
    '',
    '```mermaid',
    'graph LR',
    '  L[Light] --> O[Own] --> P[Plain]',
    '  style L fill:#f9d5d5',
    '  style O fill:#eee,color:#c00',
    '```',
    '',
    '```mermaid',
    'pie',
    '  "A" : 1',
    '```',
  ].join('\n');
  await fs.writeFile(path.join(directory, 'math.md'), source);

  const preview = await fetch(contentUrl(base, directory, 'math.md') + '?view=markdown', { headers });
  assert.equal(preview.status, 200);
  const csp = preview.headers.get('content-security-policy');
  assert.match(csp, /^sandbox allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox;/);
  assert.match(csp, /script-src 'none'/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  const html = await preview.text();
  assert.match(html, /href="\/static\/css\/theme\.css">\s*<link rel="stylesheet" href="\/vendor\/katex\/katex\.min\.css">\s*<link rel="stylesheet" href="\/static\/css\/style\.css">/);
  assert.match(html, /<span class="katex">/);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /class="katex-error"/);
  assert.match(html, /<p class="markdown-subheading"><strong>Bold label<\/strong><\/p>/);
  assert.match(html, /<p><strong>Lead:<\/strong> text<\/p>/);
  assert.match(html, /<div class="markdown-diagram" style="--diagram-width: \d+px" role="region" aria-label="Scrollable diagram" tabindex="0"><svg /);
  assert.match(html, /&lt;img src=x&gt; &amp; Label/);
  // Arrows without spaces must not become part of a node's name.
  for (const label of ['Start', 'Ok?', 'yes', 'a--b; c']) assert.ok(html.includes(`>${label}<`), label);
  assert.doesNotMatch(html, />Start--</);
  // Text on a shape with a color of its own contrasts with that color, unless the document sets it too.
  for (const [label, color] of [['Light', 'color\\(from #f9d5d5 xyz-d65 [^"]+'], ['Own', '#c00'], ['Plain', 'var\\(--_text\\)']]) {
    assert.match(html, new RegExp(`fill="${color}"[^>]*>${label}<`));
  }
  assert.doesNotMatch(html, /<img|fonts\.googleapis\.com|<script/);
  assert.match(html, /<p class="markdown-diagram-error">Diagram could not be rendered: [^<]+<\/p>\n<pre><code class="language-mermaid">pie/);

  const stylesheet = `${base}/vendor/katex/katex.min.css`;
  assert.equal((await fetch(stylesheet, { redirect: 'manual' })).status, 302);
  const css = await fetch(stylesheet, { headers });
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.match(await css.text(), /url\(fonts\/KaTeX_Main-Regular\.woff2\)/);
  const font = await fetch(`${base}/vendor/katex/fonts/KaTeX_Main-Regular.woff2`, { headers });
  assert.match(font.headers.get('content-type'), /^font\/woff2/);
  assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString('ascii'), 'wOF2');
  assert.equal((await fetch(`${base}/vendor/katex/fonts/KaTeX_Main-Regular.ttf`, { headers })).status, 404);
});

test('Markdown preview shows YAML frontmatter as a table', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const preview = async (name, source) => {
    await fs.writeFile(path.join(directory, name), source);
    const response = await fetch(contentUrl(base, directory, name) + '?view=markdown', { headers });
    assert.equal(response.status, 200);
    return response.text();
  };

  const html = await preview('skill.md', [
    '---',
    'name: demo',
    'description: Uses <b> & more',
    'tags: [a, b]',
    'meta: {owner: me, since: 2026-01-01}',
    'colors: {ink: "#0a1B2c", bad: "#fff;x", glass: "rgba(0, 0, 0, 0.5)"}',
    'fonts: {big: {size: 2, weight: 7}, small: {size: 1}}',
    'deep: {a: {b: [1]}}',
    'pairs: [[1, 2], x]',
    'authors: [{name: A, url: u}, {name: B}]',
    'jobs: {build: {os: linux}, deploy: {host: h}}',
    'issue: "#123"',
    'empty:',
    '---',
    '',
    '# Title',
  ].join('\n'));
  assert.match(html, new RegExp('<div class="markdown-table markdown-frontmatter" role="region" aria-label="Frontmatter" tabindex="0">'
    + '<table><tbody><tr><th scope="row">name</th><td>demo</td></tr>'
    + '<tr><th scope="row">description</th><td>Uses &lt;b&gt; &amp; more</td></tr>'
    + '<tr><th scope="row">tags</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="tags" tabindex="0">'
    + '<span class="tag">a</span> <span class="tag">b</span></div></td></tr>'
    + '<tr><th scope="row">meta</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="meta" tabindex="0">'
    + '<table><tbody><tr><th scope="row">owner</th><td>me</td></tr><tr><th scope="row">since</th><td>2026-01-01</td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">colors</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="colors" tabindex="0">'
    + '<table><tbody><tr><th scope="row">ink</th><td><span class="markdown-swatch" style="background: #0a1B2c"></span>#0a1B2c</td></tr><tr><th scope="row">bad</th><td>#fff;x</td></tr>'
    + '<tr><th scope="row">glass</th><td><span class="markdown-swatch" style="background: rgba\\(0, 0, 0, 0.5\\)"></span>rgba\\(0, 0, 0, 0.5\\)</td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">fonts</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="fonts" tabindex="0">'
    + '<table class="markdown-records"><thead><tr><td></td><th>size</th><th>weight</th></tr></thead><tbody>'
    + '<tr><th scope="row">big</th><td>2</td><td>7</td></tr><tr><th scope="row">small</th><td>1</td><td></td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">deep</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="deep" tabindex="0">'
    + '<table><tbody><tr><th scope="row">a</th><td><table><tbody><tr><th scope="row">b</th><td><span class="tag">1</span></td></tr></tbody></table></td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">pairs</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="pairs" tabindex="0">'
    + '<table class="markdown-records"><tbody><tr><td><span class="tag">1</span> <span class="tag">2</span></td></tr><tr><td>x</td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">authors</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="authors" tabindex="0">'
    + '<table class="markdown-records"><thead><tr><th>name</th><th>url</th></tr></thead><tbody>'
    + '<tr><td>A</td><td>u</td></tr><tr><td>B</td><td></td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">jobs</th><td><div class="markdown-frontmatter-scroll" role="region" aria-label="jobs" tabindex="0">'
    + '<table><tbody><tr><th scope="row">build</th><td><table><tbody><tr><th scope="row">os</th><td>linux</td></tr></tbody></table></td></tr><tr><th scope="row">deploy</th><td><table><tbody><tr><th scope="row">host</th><td>h</td></tr></tbody></table></td></tr></tbody></table></div></td></tr>'
    + '<tr><th scope="row">issue</th><td>#123</td></tr>'
    + '<tr><th scope="row">empty</th><td></td></tr></tbody></table></div>\n<h1 id="md-title">Title</h1>'));
  assert.doesNotMatch(html, /<hr>|<h2/);

  const invalid = await preview('invalid.md', '---\nkey: [unclosed <x>\n---\ntext\n');
  assert.match(invalid, /<pre class="markdown-frontmatter"><code class="language-yaml">key: \[unclosed &lt;x&gt;<\/code><\/pre>\n<p>text<\/p>/);

  const bomb = ['---', 'a: &a [x, x, x, x, x, x, x, x, x, x]'];
  for (let level = 1; level < 6; level += 1) bomb.push(`${'b'.repeat(level)}: &${'b'.repeat(level)} [${Array(10).fill(level === 1 ? '*a' : `*${'b'.repeat(level - 1)}`).join(', ')}]`);
  assert.match(await preview('bomb.md', [...bomb, '---', ''].join('\n')), /<pre class="markdown-frontmatter">/);

  assert.match(await preview('empty-frontmatter.md', '---\n---\n'), /This file is empty/);
  assert.match(await preview('rule.md', 'text\n\n---\nname: x\n---\n'), /<p>text<\/p>\n<hr>/);
});

test('Markdown preview handles empty, oversized, invalid, and unavailable files', async (t) => {
  const { base, headers, directory, store } = await serviceFixture(t);
  const files = [
    ['empty.md', '\n   ', 200, /This file is empty/],
    ['limit.md', Buffer.alloc(MAX_MARKDOWN_BYTES, 0x20), 200, /This file is empty/],
    ['too-large.md', Buffer.alloc(MAX_MARKDOWN_BYTES + 1, 0x20), 413, /512 KiB preview limit/],
    ['invalid.md', Buffer.concat([Buffer.alloc(8192, 0x20), Buffer.from([0xff])]), 415, /valid UTF-8/],
    ['binary.md', Buffer.from([0x00, 0x41]), 415, /valid UTF-8/],
    ['page.html', '<b>HTML</b>', 415, /Choose a \.md or \.markdown file/],
    ['missing.md', null, 404, /This file is unavailable/],
  ];
  for (const [name, content, status, message] of files) {
    if (content !== null) await fs.writeFile(path.join(directory, name), content);
    const response = await fetch(contentUrl(base, directory, name) + '?view=markdown', { headers });
    assert.equal(response.status, status, name);
    const html = await response.text();
    assert.match(html, message, name);
    if (status === 413) assert.match(html, /View source<\/span><\/a>/);
    if (name === 'invalid.md') {
      assert.match(html, /Download<\/span><\/a>/);
      assert.doesNotMatch(html, /View source<\/span><\/a>/);
    }
  }

  await fs.symlink('empty.md', path.join(directory, 'link.md'));
  const symlink = await fetch(contentUrl(base, directory, 'link.md') + '?view=markdown', { headers });
  assert.equal(symlink.status, 404);
  assert.match(await symlink.text(), /This file is unavailable/);

  if (process.getuid() !== 0) {
    await fs.writeFile(path.join(directory, 'unreadable.md'), 'Private', { mode: 0o000 });
    const unreadable = await fetch(contentUrl(base, directory, 'unreadable.md') + '?view=markdown', { headers });
    assert.equal(unreadable.status, 403);
    assert.match(await unreadable.text(), /permission to read this file/);
  }

  const growPath = path.join(directory, 'limit.md');
  const growing = await store.openFile(growPath);
  await fs.appendFile(growPath, 'x');
  assert.equal((await readMarkdownPreview(growing, growPath)).status, 413);
  assert.equal(growing.handle.fd, -1);
});

test('the Markdown editor is a page of its own without file content', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const name = 'No&tes".md';
  await fs.writeFile(path.join(directory, name), '# <b>Private</b>\n');
  const url = contentUrl(base, directory, name);
  assert.equal((await fetch(`${url}?view=edit`, { redirect: 'manual' })).status, 302);

  const editor = await fetch(`${url}?view=edit`, { headers });
  assert.equal(editor.status, 200);
  assert.equal(editor.headers.get('cache-control'), 'no-store');
  const policy = editor.headers.get('content-security-policy');
  assert.match(policy, /^sandbox .*default-src 'none'; script-src 'self'; connect-src 'self';/);
  assert.doesNotMatch(policy, /unsafe|allow-forms|allow-popups|allow-top-navigation/);
  const html = await editor.text();
  assert.doesNotMatch(html, /Private|<form| style="/);
  assert.match(html, /<h1>No&amp;tes&quot;\.md<\/h1>/);
  assert.match(html, /data-content-url="\/api\/files\/content\/[^"]+\/No%26tes%22\.md" data-max-bytes="524288"/);
  assert.match(html, /id="markdown-editor-preview"[^>]+ href="[^"]+No%26tes%22\.md\?view=markdown"/);
  const script = await (await fetch(`${base}/static/js/markdown-editor.mjs`)).text();
  for (const [, id] of script.matchAll(/\bget\('([a-z-]+)'\)/g)) assert.match(html, new RegExp(`id="markdown-editor-${id}"`), id);

  // The reader leads to the editor, but keeps running no script. Inside the file viewer it has no header.
  const reader = await fetch(`${url}?view=markdown`, { headers });
  assert.match(reader.headers.get('content-security-policy'), /script-src 'none'/);
  assert.match(await reader.text(), /href="[^"]+No%26tes%22\.md\?view=edit" title="Edit"/);
  const framed = await fetch(`${url}?view=markdown`, { headers: { ...headers, 'Sec-Fetch-Dest': 'iframe' } });
  assert.doesNotMatch(await framed.text(), /view=edit/);

  const files = [
    ['empty.md', '', 200, /id="markdown-editor-text"/, true],
    ['limit.markdown', Buffer.alloc(MAX_MARKDOWN_BYTES, 0x20), 200, /id="markdown-editor-text"/, true],
    ['too-large.md', Buffer.alloc(MAX_MARKDOWN_BYTES + 1, 0x20), 413, /512 KiB preview limit/, false],
    ['binary.md', Buffer.from([0x00, 0x41]), 415, /not valid UTF-8/, false],
    ['table.jsonl', '{}', 415, /Choose a \.md or \.markdown file to edit/, false],
    ['missing.md', null, 404, /This file is unavailable/, false],
  ];
  for (const [file, content, status, message, editable] of files) {
    if (content !== null) await fs.writeFile(path.join(directory, file), content);
    const response = await fetch(`${contentUrl(base, directory, file)}?view=edit`, { headers });
    assert.equal(response.status, status, file);
    assert.match(await response.text(), message, file);
    const page = await (await fetch(`${contentUrl(base, directory, file)}?view=markdown`, { headers })).text();
    assert.equal(page.includes('?view=edit'), editable, file);
  }
});

test('Markdown saves replace only the version that was loaded', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const file = path.join(directory, 'notes.md');
  await fs.writeFile(file, '');
  const url = contentUrl(base, file);
  const save = (version, body) => fetch(`${url}?${new URLSearchParams({ version })}`, { method: 'PUT', headers, body });
  // The editor asks for the first byte to learn the version, also of an empty file.
  const empty = await fetch(url, { headers: { ...headers, Range: 'bytes=0-0' } });
  assert.equal(empty.status, 416);
  const version = empty.headers.get('x-file-version');
  const saved = await save(version, '\uFEFF# Größe\r\n');
  assert.equal(saved.status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFF# Größe\r\n');
  assert.equal((await save(version, '# Lost')).status, 412);
  const current = (await saved.json()).version;
  for (const size of [MAX_MARKDOWN_BYTES + 1, MAX_JSONL_BYTES + 1]) {
    const oversized = await save(current, Buffer.alloc(size, 0x20));
    assert.equal(oversized.status, 413);
    assert.match((await oversized.json()).error, /512 KiB limit/);
  }
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFF# Größe\r\n');
});

test('JSONL preview serves the table page without file content', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  const name = 'Bud&get".JSONL';
  await fs.writeFile(path.join(directory, name), '{"name":"<b>Hosting</b>"}\n');
  const previewUrl = contentUrl(base, directory, name) + '?view=jsonl';

  const anonymous = await fetch(previewUrl, { redirect: 'manual' });
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');

  const preview = await fetch(previewUrl, { headers });
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-type'), /^text\/html/);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.equal(preview.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  const policy = preview.headers.get('content-security-policy');
  assert.match(policy, /^sandbox /);
  assert.match(policy, /default-src 'none'; script-src 'self'; connect-src 'self';/);
  assert.doesNotMatch(policy, /unsafe|allow-forms|allow-popups|allow-top-navigation/);
  const html = await preview.text();
  assert.match(html, /<title>Bud&amp;get&quot;\.JSONL — Terminal<\/title>/);
  assert.match(html, /data-content-url="\/api\/files\/content\/[^"]+\/Bud%26get%22\.JSONL" data-max-bytes="5242880"/);
  assert.match(html, /<script type="module" src="\/static\/js\/jsonl-table\.mjs"><\/script>/);
  assert.match(html, /<h1>Bud&amp;get&quot;\.JSONL<\/h1>/);
  assert.doesNotMatch(html, / style="/);
  assert.match(html, /<span>View source<\/span><\/a>/);
  assert.match(html, /\?download=1" title="Download" download>.*<span>Download<\/span><\/a>/);
  assert.doesNotMatch(html, /Hosting|<form/);
  const framed = await (await fetch(previewUrl, { headers: { ...headers, 'Sec-Fetch-Dest': 'iframe' } })).text();
  assert.match(framed, /id="jsonl-search"/);
  assert.doesNotMatch(framed, /<h1>|View source|Download/, 'the viewer has its own title and links');
  assert.match(framed, /<body class="preview-page preview-wide preview-framed">/);
  assert.doesNotMatch(html, /preview-framed/);
  // Every element the page script looks up exists in the markup.
  const script = await (await fetch(`${base}/static/js/jsonl-table.mjs`)).text();
  for (const [, id] of script.matchAll(/\bget\('([a-z-]+)'\)/g)) assert.match(html, new RegExp(`id="jsonl-${id}"`), id);
  // Every module the page loads is served, and none of them parses file content as HTML.
  const scripts = path.join(__dirname, '..', 'public', 'js');
  for (const name of (await fs.readdir(scripts)).filter((entry) => /^(?:jsonl-.*|markdown-editor|file-saving|line-endings)\.mjs$/.test(entry))) {
    const module = await fetch(`${base}/static/js/${name}`);
    assert.match(module.headers.get('content-type'), /javascript/, name);
    assert.doesNotMatch(await module.text(), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, name);
  }

  const files = [
    ['empty.jsonl', '', 200, /id="jsonl-grid"/],
    ['limit.jsonl', Buffer.alloc(MAX_JSONL_BYTES, 0x20), 200, /id="jsonl-grid"/],
    ['too-large.jsonl', Buffer.alloc(MAX_JSONL_BYTES + 1, 0x20), 413, /5 MiB table limit/],
    ['binary.jsonl', Buffer.from([0x00, 0x41]), 415, /not valid UTF-8/],
    ['page.md', '# Title', 415, /Choose a \.jsonl file/],
    ['missing.jsonl', null, 404, /This file is unavailable/],
  ];
  for (const [file, content, status, message] of files) {
    if (content !== null) await fs.writeFile(path.join(directory, file), content);
    const response = await fetch(contentUrl(base, directory, file) + '?view=jsonl', { headers });
    assert.equal(response.status, status, file);
    assert.match(await response.text(), message, file);
  }
  if (process.getuid() !== 0) {
    await fs.writeFile(path.join(directory, 'unreadable.jsonl'), '{}', { mode: 0o000 });
    const unreadable = await fetch(contentUrl(base, directory, 'unreadable.jsonl') + '?view=jsonl', { headers });
    assert.equal(unreadable.status, 403);
  }
  for (const view of ['view=other', 'view=jsonl&view=markdown', 'view=jsonl&download=1']) {
    const raw = await fetch(contentUrl(base, directory, name) + `?${view}`, { headers });
    assert.doesNotMatch(raw.headers.get('content-type'), /html/, view);
  }
});

test('JSONL saves replace only the version that was loaded', async (t) => {
  const { base, headers, directory, root } = await serviceFixture(t);
  const file = path.join(directory, 'budget.jsonl');
  const original = '{"name":"Hosting"}\n';
  await fs.writeFile(file, original, { mode: 0o640 });
  await fs.chmod(file, 0o640);
  const url = contentUrl(base, file);
  const loadVersion = async () => {
    const response = await fetch(url, { headers });
    await response.arrayBuffer();
    return response.headers.get('x-file-version');
  };
  const save = (version, body, { target = url, ...extra } = {}) => fetch(`${target}?${new URLSearchParams({ version })}`,
    { method: 'PUT', headers: { ...headers, ...extra }, body });

  const version = await loadVersion();
  assert.equal((await fetch(`${url}?version=${version}`, { method: 'PUT', body: 'x' })).status, 401);
  assert.equal((await fetch(`${url}?version=${version}`, { method: 'PUT', body: 'x',
    headers: { Cookie: headers.Cookie, 'Content-Type': 'application/octet-stream' } })).status, 403);
  assert.equal((await save(version, 'x', { 'Content-Type': 'application/json' })).status, 415);
  const oversized = await save(version, Buffer.alloc(MAX_JSONL_BYTES + 1, 0x20));
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error, /5 MiB limit/);
  assert.equal(await fs.readFile(file, 'utf8'), original);

  const edited = '{"name":"Hosting","amount":120}\n';
  const saved = await save(version, edited);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get('cache-control'), 'no-store');
  const { version: savedVersion } = await saved.json();
  assert.equal(savedVersion, await loadVersion());
  assert.equal(await fs.readFile(file, 'utf8'), edited);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  assert.deepEqual(await partials(directory), []);

  // The response was lost and the same content is sent again.
  const retried = await save(version, edited);
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).version, savedVersion);

  await fs.appendFile(file, '{"name":"Insurance"}\n');
  const conflict = await save(savedVersion, '{"name":"Lost"}\n');
  assert.equal(conflict.status, 412);
  assert.equal((await conflict.json()).error, 'This file changed on disk.');
  assert.equal(await fs.readFile(file, 'utf8'), `${edited}{"name":"Insurance"}\n`);
  assert.equal((await save('', '{"name":"Lost"}\n')).status, 412);

  const emptied = await save(await loadVersion(), '');
  assert.equal(emptied.status, 200);
  assert.equal((await fs.stat(file)).size, 0);

  await fs.writeFile(path.join(directory, 'notes.txt'), 'Notes');
  assert.equal((await save('x', 'Changed', { target: contentUrl(base, directory, 'notes.txt') })).status, 415);
  const missing = await save('x', 'x', { target: contentUrl(base, directory, 'missing.jsonl') });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /This file is unavailable/);
  await assert.rejects(fs.stat(path.join(directory, 'missing.jsonl')), { code: 'ENOENT' });

  await fs.writeFile(path.join(root, 'outside.jsonl'), original);
  await fs.symlink(path.join(root, 'outside.jsonl'), path.join(directory, 'link.jsonl'));
  assert.equal((await save('x', 'x', { target: contentUrl(base, directory, 'link.jsonl') })).status, 404);
  assert.equal(await fs.readFile(path.join(root, 'outside.jsonl'), 'utf8'), original);

  if (process.getuid() !== 0) {
    await fs.writeFile(path.join(directory, 'locked.jsonl'), original, { mode: 0o444 });
    const locked = contentUrl(base, directory, 'locked.jsonl');
    const response = await fetch(locked, { headers });
    await response.arrayBuffer();
    const denied = await save(response.headers.get('x-file-version'), 'x', { target: locked });
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /permission to change this file/);
    assert.equal(await fs.readFile(path.join(directory, 'locked.jsonl'), 'utf8'), original);
  }
  assert.deepEqual(await partials(directory), []);
});

test('folder archive API streams authenticated ZIP attachments', async (t) => {
  const { base, headers, directory } = await serviceFixture(t);
  await fs.writeFile(path.join(directory, 'project', 'a.txt'), 'compressible '.repeat(2000));
  await fs.writeFile(path.join(directory, 'project', '.env'), 'SECRET=1');
  const get = (query) => fetch(`${base}/api/files/archive?${query}`,
    { headers: { Cookie: headers.Cookie, 'Accept-Encoding': 'gzip' } });

  assert.equal((await fetch(`${base}/api/files/archive?path=project`)).status, 401);
  const escaped = await get('path=escape');
  assert.equal(escaped.headers.get('content-disposition'), "attachment; filename*=UTF-8''outside.zip");
  await escaped.arrayBuffer();
  assert.equal((await get('path=missing')).status, 400);
  assert.equal((await get('path=a&path=b')).status, 400);

  const archive = await get(`path=${encodeURIComponent(path.join(directory, 'project'))}`);
  assert.equal(archive.status, 200);
  assert.equal(archive.headers.get('content-type'), 'application/zip');
  assert.equal(archive.headers.get('content-disposition'), "attachment; filename*=UTF-8''project.zip");
  assert.equal(archive.headers.get('cache-control'), 'no-store, no-transform');
  assert.equal(archive.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(archive.headers.get('content-encoding'), null);
  assert.deepEqual(readZip(Buffer.from(await archive.arrayBuffer())).map((entry) => entry.name),
    ['project/', 'project/a.txt']);

  const hidden = await get('path=project&hidden=1');
  assert.deepEqual(readZip(Buffer.from(await hidden.arrayBuffer())).map((entry) => entry.name),
    ['project/', 'project/.env', 'project/a.txt']);
  const root = await get('');
  assert.equal(root.headers.get('content-disposition'), "attachment; filename*=UTF-8''workspace.zip");
  await root.arrayBuffer();
});

test('graceful shutdown ends folder archives that are still streaming', async (t) => {
  const { base, headers, directory, service } = await serviceFixture(t);
  // Random bytes do not compress, so the archive outgrows the socket buffers and stays open.
  await fs.writeFile(path.join(directory, 'project', 'random.bin'), require('node:crypto').randomBytes(32 * 1024 * 1024));
  const response = await fetch(`${base}/api/files/archive?path=project`, { headers });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  await reader.read();
  await service.stop();
  await assert.rejects(async () => { while (!(await reader.read()).done); });
});

test('a browser that leaves while a file or folder is opened leaves nothing open', async (t) => {
  const { service, base, headers, directory } = await serviceFixture(t);
  await fs.writeFile(path.join(directory, 'project', 'photo.png'), 'x'.repeat(200 * 1024));
  const { openFile, archive } = WorkspaceFileStore.prototype;
  t.after(() => Object.assign(WorkspaceFileStore.prototype, { openFile, archive }));
  const connections = () => new Promise((resolve) => service.server.getConnections((_error, count) => resolve(count)));
  let leave;
  let opened;
  // Hands over the opened source only after the connection has closed.
  const afterLeaving = (open) => async function openLate(...options) {
    const result = await open.apply(this, options);
    leave();
    while (await connections()) await new Promise((resolve) => setTimeout(resolve, 5));
    opened(result);
    return result;
  };
  WorkspaceFileStore.prototype.openFile = afterLeaving(openFile);
  WorkspaceFileStore.prototype.archive = afterLeaving(archive);
  const request = (url) => new Promise((resolve) => {
    opened = resolve;
    const pending = http.get(`${base}${url}`, { headers, agent: false });
    pending.on('error', () => {});
    leave = () => pending.destroy();
  });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

  const { handle } = await request(`/api/files/content${directory}/project/photo.png`);
  await settled();
  assert.equal(handle.fd, -1);
  const { stream } = await request(`/api/files/archive?path=${encodeURIComponent(path.join(directory, 'project'))}`);
  await settled();
  assert.equal(stream.destroyed, true);
  const open = await Promise.all((await fs.readdir('/proc/self/fd')).map((fd) => fs.readlink(`/proc/self/fd/${fd}`).catch(() => '')));
  assert.deepEqual(open.filter((target) => target.startsWith(directory)), []);
});
