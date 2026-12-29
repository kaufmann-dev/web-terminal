'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { RecentFolders } = require('../recent-folders');

async function fixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'recent-folders-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const filePath = path.join(home, 'state', 'recent-folders.json');
  const errors = [];
  const create = async () => {
    const recent = new RecentFolders({ filePath, home, logger: { error: (message) => errors.push(message) } });
    await recent.initialize();
    return recent;
  };
  const folder = async (name) => {
    await fs.mkdir(path.join(home, name), { recursive: true });
    return path.join(home, name);
  };
  return { home, filePath, errors, create, folder };
}

test('recent folders are listed newest first, once each, without the home folder and deleted ones', async (t) => {
  const { home, filePath, errors, create, folder } = await fixture(t);
  const recent = await create();
  assert.deepEqual(await recent.list(), []);
  const [a, b, c, d, e] = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(folder));
  for (const entry of [a, b, home, a, c, d, e]) recent.add(entry);
  assert.deepEqual(await recent.list(), [e, d, c, a]);
  await fs.rmdir(d);
  assert.deepEqual(await recent.list(), [e, c, a, b]);

  await recent.add(b);
  assert.deepEqual(await (await create()).list(), [b, e, c, a], 'they survive a restart');
  assert.equal((await fs.stat(filePath)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(path.dirname(filePath)), ['recent-folders.json']);
  assert.deepEqual(errors, []);
});

test('a damaged file and a failed write only cost the recent folders', async (t) => {
  const { filePath, errors, create, folder } = await fixture(t);
  await create();
  await fs.writeFile(filePath, '{"not": "a list"}');
  const recent = await create();
  const a = await folder('a');
  assert.deepEqual(await recent.list(), []);
  assert.equal(errors.length, 1);
  await fs.rm(path.dirname(filePath), { recursive: true });
  await recent.add(a);
  assert.equal(errors.length, 2);
  assert.deepEqual(await recent.list(), [a]);
});
