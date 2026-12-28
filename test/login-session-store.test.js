'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { SESSION_IDLE_TTL_MS, createWebTerminal } = require('../app');
const { LoginSessionStore } = require('../login-session-store');
const {
  authenticate,
  cookieHeader,
  createFakeOpenidClient,
  oidcServiceOptions,
} = require('./oidc-test-helpers');

function temporaryDatabase(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'web-terminal-logins-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'logins', 'logins.sqlite');
}

function openStore(t, options = {}) {
  const store = new LoginSessionStore({
    databasePath: ':memory:', deadlineOf: (value) => value.deadline, now: () => 1000, ...options,
  });
  store.initialize();
  t.after(() => store.close());
  return {
    get: promisify(store.get.bind(store)),
    set: promisify(store.set.bind(store)),
    all: promisify(store.all.bind(store)),
  };
}

test('a login survives a restart, but not its deadline or a logout', async (t) => {
  const loginDatabasePath = temporaryDatabase(t);
  let currentTime = 1_800_000_000_000;
  const openidClient = createFakeOpenidClient();
  const start = async () => {
    const service = createWebTerminal(oidcServiceOptions({
      loginDatabasePath,
      openidClient,
      now: () => currentTime,
      sessionManager: { listSessions: () => [], shutdown: async () => {} },
    }));
    await service.start({ port: 0, host: '127.0.0.1' });
    t.after(() => service.stop());
    return { service, baseUrl: `http://127.0.0.1:${service.server.address().port}` };
  };
  const status = async (baseUrl, cookies) => (await fetch(`${baseUrl}/api/terminal-sessions`, {
    headers: { Cookie: cookieHeader(cookies) },
  })).status;

  let { service, baseUrl } = await start();
  const kept = await authenticate(baseUrl, openidClient);
  const loggedOut = await authenticate(baseUrl, openidClient);
  await service.stop();

  ({ service, baseUrl } = await start());
  assert.equal(await status(baseUrl, kept.cookies), 200);
  // The CSRF token from before the restart still works too.
  const logout = await fetch(`${baseUrl}/logout`, {
    method: 'POST',
    headers: { Cookie: cookieHeader(loggedOut.cookies), 'CSRF-Token': loggedOut.csrfToken },
    redirect: 'manual',
  });
  assert.ok(logout.status < 400, `logout answered ${logout.status}`);
  await service.stop();

  ({ service, baseUrl } = await start());
  assert.equal(await status(baseUrl, loggedOut.cookies), 401);
  assert.equal(await status(baseUrl, kept.cookies), 200);
  await service.stop();

  currentTime += SESSION_IDLE_TTL_MS;
  ({ service, baseUrl } = await start());
  assert.equal(await status(baseUrl, kept.cookies), 401);
});

test('the login file is private and never holds a usable session ID', async (t) => {
  const databasePath = temporaryDatabase(t);
  const store = openStore(t, { databasePath });
  await store.set('secret-session-id', { deadline: 2000 });
  assert.equal(fs.statSync(path.dirname(databasePath)).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(path.dirname(databasePath))) {
    const content = fs.readFileSync(path.join(path.dirname(databasePath), name));
    assert.equal(content.includes('secret-session-id'), false, name);
  }
});

test('unfinished sign-ins never push out a login', async (t) => {
  const store = openStore(t, { maxSessions: 3 });
  await store.set('login', { deadline: 9000 });
  for (let index = 0; index < 10; index += 1) await store.set(`sign-in-${index}`, { deadline: 2000 + index });
  assert.equal(Object.keys(await store.all()).length, 3);
  assert.deepEqual(await store.get('login'), { deadline: 9000 });
});

test('a damaged login file is replaced', async (t) => {
  const databasePath = temporaryDatabase(t);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.writeFileSync(databasePath, 'not a database '.repeat(1000));
  t.mock.method(console, 'error', () => {});
  const store = openStore(t, { databasePath });
  await store.set('login', { deadline: 2000 });
  assert.deepEqual(await store.get('login'), { deadline: 2000 });
});
