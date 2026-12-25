'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  OIDC_TRANSACTION_TTL_MS,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_IDLE_TTL_MS,
  createWebTerminal,
  getApplicationSessionDeadline,
  isApplicationSessionActive,
  normalizeIssuerUrl,
} = require('../app');
const {
  DEFAULT_ISSUER,
  authenticate,
  cookieHeader,
  createFakeOpenidClient,
  oidcServiceOptions,
  updateCookies,
} = require('./oidc-test-helpers');

async function allStoredSessions(store) {
  const sessions = await new Promise((resolve, reject) => {
    store.all((err, result) => (err ? reject(err) : resolve(result)));
  });
  return Object.values(sessions);
}

async function onlyStoredSession(store) {
  const sessions = await allStoredSessions(store);
  assert.equal(sessions.length, 1);
  return sessions[0];
}

async function startService(t, overrides = {}) {
  const service = createWebTerminal({
    ...oidcServiceOptions(),
    sessionManager: {
      listSessions: () => [],
      shutdown: async () => {},
      ...overrides.sessionManager,
    },
    ...overrides,
  });
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());
  return {
    service,
    baseUrl: `http://127.0.0.1:${service.server.address().port}`,
  };
}

test('OIDC issuer URLs are exact HTTP(S) discovery issuers', () => {
  assert.equal(normalizeIssuerUrl(DEFAULT_ISSUER), DEFAULT_ISSUER);
  assert.equal(normalizeIssuerUrl('https://identity.example/issuer?tenant=one'), null);
  assert.equal(normalizeIssuerUrl('https://user@identity.example/issuer'), null);
  assert.equal(normalizeIssuerUrl('file:///issuer'), null);
});

test('startup discovers OIDC metadata and requires login and logout endpoints', async (t) => {
  const openidClient = createFakeOpenidClient();
  const { service } = await startService(t, { openidClient });
  assert.deepEqual(openidClient.calls.discovery, [{
    issuer: DEFAULT_ISSUER,
    clientId: 'test-client',
    clientSecret: 'test-client-secret',
  }]);
  assert.ok(service.server.listening);

  for (const endpoint of ['authorization_endpoint', 'token_endpoint', 'end_session_endpoint']) {
    const incompatibleClient = createFakeOpenidClient({ metadata: { [endpoint]: undefined } });
    const incompatibleService = createWebTerminal(oidcServiceOptions({
      openidClient: incompatibleClient,
    }));
    await assert.rejects(
      incompatibleService.start({ port: 0, host: '127.0.0.1' }),
      new RegExp(`missing ${endpoint}`),
    );
  }
});

test('startup requires OIDC configuration without an application identity allowlist', () => {
  assert.doesNotThrow(() => createWebTerminal(oidcServiceOptions()));
  assert.throws(
    () => createWebTerminal(oidcServiceOptions({ oidcClientSecret: '' })),
    /Missing required environment variables/,
  );
});

test('xterm browser modules require authentication', async (t) => {
  const openidClient = createFakeOpenidClient();
  const { baseUrl } = await startService(t, { openidClient });
  const xtermPath = '/vendor/xterm/xterm.mjs';
  const unauthenticatedResponse = await fetch(`${baseUrl}${xtermPath}`, {
    redirect: 'manual',
  });
  assert.equal(unauthenticatedResponse.status, 302);
  assert.equal(unauthenticatedResponse.headers.get('location'), '/');

  const { cookies } = await authenticate(baseUrl, openidClient);
  for (const modulePath of [
    xtermPath,
    '/vendor/xterm/addon-fit.mjs',
    '/vendor/xterm/addon-web-links.mjs',
  ]) {
    const response = await fetch(`${baseUrl}${modulePath}`, {
      headers: { Cookie: cookieHeader(cookies) },
    });
    assert.equal(response.status, 200, modulePath);
    assert.match(response.headers.get('content-type'), /javascript/, modulePath);
    assert.ok((await response.arrayBuffer()).byteLength > 0, modulePath);
  }
});

test('authorization uses openid-only PKCE, state, nonce, and one-time transactions', async (t) => {
  let currentTime = 1_800_000_000_000;
  const openidClient = createFakeOpenidClient();
  const { baseUrl } = await startService(t, { openidClient, now: () => currentTime });
  const cookies = new Map();

  const loginResponse = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
  updateCookies(cookies, loginResponse);
  assert.equal(loginResponse.status, 302);
  const authorizationUrl = new URL(loginResponse.headers.get('location'));
  assert.equal(authorizationUrl.searchParams.get('scope'), 'openid');
  assert.equal(authorizationUrl.searchParams.has('offline_access'), false);
  assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorizationUrl.searchParams.get('code_challenge'), 'challenge-verifier-1');
  assert.equal(authorizationUrl.searchParams.get('state'), 'state-1');
  assert.equal(authorizationUrl.searchParams.get('nonce'), 'nonce-1');
  assert.equal(
    authorizationUrl.searchParams.get('redirect_uri'),
    'https://terminal.example/auth/callback',
  );

  const badState = await fetch(`${baseUrl}/auth/callback?code=code&state=wrong`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(badState.status, 400);
  const replay = await fetch(`${baseUrl}/auth/callback?code=code&state=state-1`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(replay.status, 400);

  const secondLogin = await fetch(`${baseUrl}/login`, {
    headers: { Cookie: cookieHeader(cookies) },
    redirect: 'manual',
  });
  updateCookies(cookies, secondLogin);
  currentTime += OIDC_TRANSACTION_TTL_MS;
  const expired = await fetch(`${baseUrl}/auth/callback?code=code&state=state-2`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(expired.status, 400);
  const expiredPage = await expired.text();
  assert.match(expiredPage, /<h1>Sign-in failed<\/h1>/);
  assert.match(expiredPage, /<a class="button button-primary" href="\/login">Sign in again<\/a>/);
});

test('callback regenerates the session and admits provider-authorized subjects', async (t) => {
  const openidClient = createFakeOpenidClient();
  const { service, baseUrl } = await startService(t, { openidClient });
  const cookies = new Map();
  const loginResponse = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
  updateCookies(cookies, loginResponse);
  const transactionSessionId = cookies.get('terminal.sid');
  const authorizationUrl = new URL(loginResponse.headers.get('location'));

  const callbackResponse = await fetch(
    `${baseUrl}/auth/callback?code=code&state=${authorizationUrl.searchParams.get('state')}`,
    { headers: { Cookie: cookieHeader(cookies) }, redirect: 'manual' },
  );
  updateCookies(cookies, callbackResponse);
  assert.equal(callbackResponse.status, 302);
  assert.notEqual(cookies.get('terminal.sid'), transactionSessionId);
  assert.equal(openidClient.calls.grants[0].checks.pkceCodeVerifier, 'verifier-1');
  assert.equal(openidClient.calls.grants[0].checks.expectedState, 'state-1');
  assert.equal(openidClient.calls.grants[0].checks.expectedNonce, 'nonce-1');

  const storedSession = await onlyStoredSession(service.sessionStore);
  assert.equal(Object.hasOwn(storedSession, 'issuer'), false);
  assert.equal(Object.hasOwn(storedSession, 'subject'), false);
  assert.equal(storedSession.idToken, 'logout-id-token');
  assert.equal(Object.hasOwn(storedSession, 'access_token'), false);
  assert.equal(Object.hasOwn(storedSession, 'refresh_token'), false);
  assert.equal(JSON.stringify(storedSession).includes('discarded-access-token'), false);
  assert.equal(JSON.stringify(storedSession).includes('discarded-refresh-token'), false);
  const sessionCookie = callbackResponse.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('terminal.sid='));
  const cookieExpiry = /Expires=([^;]+)/.exec(sessionCookie)[1];
  assert.equal(
    new Date(cookieExpiry).getTime(),
    Math.floor(new Date(storedSession.cookie.expires).getTime() / 1000) * 1000,
  );

  const otherSubjectClient = createFakeOpenidClient({ subject: 'different-user' });
  const otherSubject = await startService(t, { openidClient: otherSubjectClient });
  const otherSubjectCookies = new Map();
  const otherSubjectLogin = await fetch(`${otherSubject.baseUrl}/login`, { redirect: 'manual' });
  updateCookies(otherSubjectCookies, otherSubjectLogin);
  const otherSubjectAuthorization = new URL(otherSubjectLogin.headers.get('location'));
  const otherSubjectCallback = await fetch(
    `${otherSubject.baseUrl}/auth/callback?code=code&state=${otherSubjectAuthorization.searchParams.get('state')}`,
    { headers: { Cookie: cookieHeader(otherSubjectCookies) }, redirect: 'manual' },
  );
  assert.equal(otherSubjectCallback.status, 302);
  const otherSubjectSession = await onlyStoredSession(otherSubject.service.sessionStore);
  assert.equal(Object.hasOwn(otherSubjectSession, 'subject'), false);
});

test('callback rejects claims from an issuer other than the discovery issuer', async (t) => {
  const openidClient = createFakeOpenidClient({
    claims: {
      iss: 'https://other-identity.example/application/o/web-terminal/',
      sub: 'provider-authorized-user',
      nonce: 'nonce-1',
    },
  });
  const { service, baseUrl } = await startService(t, { openidClient });
  const cookies = new Map();
  const loginResponse = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
  updateCookies(cookies, loginResponse);
  const authorizationUrl = new URL(loginResponse.headers.get('location'));
  const callbackResponse = await fetch(
    `${baseUrl}/auth/callback?code=code&state=${authorizationUrl.searchParams.get('state')}`,
    { headers: { Cookie: cookieHeader(cookies) }, redirect: 'manual' },
  );

  assert.equal(callbackResponse.status, 400);
  assert.equal((await allStoredSessions(service.sessionStore)).length, 0);
});

test('interactive HTTP activity extends idle expiry but passive requests do not', async (t) => {
  let currentTime = 1_800_000_000_000;
  const openidClient = createFakeOpenidClient();
  const { service, baseUrl } = await startService(t, {
    openidClient,
    now: () => currentTime,
  });
  const { cookies } = await authenticate(baseUrl, openidClient);
  const loginSession = await onlyStoredSession(service.sessionStore);
  assert.equal(loginSession.loginAt, currentTime);
  assert.equal(loginSession.lastActivityAt, currentTime);
  assert.equal(
    new Date(loginSession.cookie.expires).getTime(),
    currentTime + SESSION_IDLE_TTL_MS,
  );

  currentTime += 23 * 60 * 60 * 1000;
  const csrfResponse = await fetch(`${baseUrl}/csrf-token`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(csrfResponse.status, 200);
  const csrfCookie = csrfResponse.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('terminal.csrf='));
  assert.match(csrfCookie, new RegExp(
    `Expires=${new Date(loginSession.loginAt + SESSION_ABSOLUTE_TTL_MS).toUTCString()}`,
  ));
  const afterPassiveRequest = await onlyStoredSession(service.sessionStore);
  assert.equal(afterPassiveRequest.lastActivityAt, loginSession.lastActivityAt);

  const terminalResponse = await fetch(`${baseUrl}/terminal`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(terminalResponse.status, 200);
  updateCookies(cookies, terminalResponse);
  const afterNavigation = await onlyStoredSession(service.sessionStore);
  assert.equal(afterNavigation.lastActivityAt, currentTime);
  assert.equal(
    new Date(afterNavigation.cookie.expires).getTime(),
    currentTime + SESSION_IDLE_TTL_MS,
  );

  const absoluteDeadline = loginSession.loginAt + SESSION_ABSOLUTE_TTL_MS;
  while (currentTime + (23 * 60 * 60 * 1000) < absoluteDeadline - (60 * 60 * 1000)) {
    currentTime += 23 * 60 * 60 * 1000;
    const keepAliveNavigation = await fetch(`${baseUrl}/terminal`, {
      headers: { Cookie: cookieHeader(cookies) },
    });
    assert.equal(keepAliveNavigation.status, 200);
    updateCookies(cookies, keepAliveNavigation);
  }
  currentTime = loginSession.loginAt + SESSION_ABSOLUTE_TTL_MS - (60 * 60 * 1000);
  const finalNavigation = await fetch(`${baseUrl}/terminal`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(finalNavigation.status, 200);
  const cappedSession = await onlyStoredSession(service.sessionStore);
  assert.equal(
    new Date(cappedSession.cookie.expires).getTime(),
    loginSession.loginAt + SESSION_ABSOLUTE_TTL_MS,
  );
});

test('accepted terminal-session mutations count as interactive activity', async (t) => {
  let currentTime = 1_800_000_000_000;
  const ids = new Set();
  const currentSessions = [];
  const sessionManager = {
    listSessions: () => [...ids].map((id) => ({ id, label: '~', program: 'bash', directory: '~' })),
    createSession: (currentSession) => {
      currentSessions.push(currentSession);
      ids.add('0a1b2c3d');
      return { id: '0a1b2c3d' };
    },
    updateSession: (id) => ids.has(id),
    deleteSession: async (id) => ids.delete(id),
    shutdown: async () => {},
  };
  const openidClient = createFakeOpenidClient();
  const { service, baseUrl } = await startService(t, {
    openidClient,
    now: () => currentTime,
    sessionManager,
  });
  const { cookies, csrfToken } = await authenticate(baseUrl, openidClient);

  currentTime += 1000;
  const createResponse = await fetch(`${baseUrl}/api/terminal-sessions`, {
    method: 'POST',
    headers: {
      'CSRF-Token': csrfToken,
      Cookie: cookieHeader(cookies),
    },
  });
  assert.equal(createResponse.status, 201);
  assert.deepEqual(await createResponse.json(), { session: { id: '0a1b2c3d' } });
  assert.equal((await onlyStoredSession(service.sessionStore)).lastActivityAt, currentTime);

  const createFrom = (currentSession) => fetch(`${baseUrl}/api/terminal-sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CSRF-Token': csrfToken, Cookie: cookieHeader(cookies) },
    body: JSON.stringify({ currentSession }),
  });
  assert.equal((await createFrom('0a1b2c3d')).status, 201);
  assert.equal((await createFrom('../etc')).status, 400);
  assert.deepEqual(currentSessions, [undefined, '0a1b2c3d']);

  currentTime += 1000;
  const pollResponse = await fetch(`${baseUrl}/api/terminal-sessions`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(pollResponse.status, 200);
  assert.deepEqual((await pollResponse.json()).sessions.map((session) => session.id), ['0a1b2c3d']);
  assert.equal((await onlyStoredSession(service.sessionStore)).lastActivityAt, currentTime - 1000);

  const change = (id, body, token = csrfToken) => fetch(`${baseUrl}/api/terminal-sessions/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'CSRF-Token': token, Cookie: cookieHeader(cookies) },
    body: JSON.stringify(body),
  });
  for (const body of [{}, { name: 5 }, { position: -1 }, { position: 1.5 }]) {
    assert.equal((await change('0a1b2c3d', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await change('ffffffff', { name: 'x' })).status, 404);
  assert.equal((await change('0a1b2c3d', { name: 'x' }, 'wrong')).status, 403);
  assert.equal((await onlyStoredSession(service.sessionStore)).lastActivityAt, currentTime - 1000);
  const changeResponse = await change('0a1b2c3d', { name: 'x', position: 0 });
  assert.equal(changeResponse.status, 200);
  assert.deepEqual((await changeResponse.json()).sessions.map((session) => session.id), ['0a1b2c3d']);
  assert.equal((await onlyStoredSession(service.sessionStore)).lastActivityAt, currentTime);

  currentTime += 1000;
  const deleteResponse = await fetch(`${baseUrl}/api/terminal-sessions/0a1b2c3d`, {
    method: 'DELETE',
    headers: {
      'CSRF-Token': csrfToken,
      Cookie: cookieHeader(cookies),
    },
  });
  assert.equal(deleteResponse.status, 204);
  assert.equal((await onlyStoredSession(service.sessionStore)).lastActivityAt, currentTime);
});

test('idle and absolute deadlines invalidate local authorization', async (t) => {
  const base = 1_800_000_000_000;
  assert.equal(isApplicationSessionActive({
    authenticated: true,
    loginAt: base,
    lastActivityAt: base,
  }, base + SESSION_IDLE_TTL_MS - 1), true);
  assert.equal(isApplicationSessionActive({
    authenticated: true,
    loginAt: base,
    lastActivityAt: base,
  }, base + SESSION_IDLE_TTL_MS), false);
  assert.equal(getApplicationSessionDeadline({
    loginAt: base,
    lastActivityAt: base + SESSION_ABSOLUTE_TTL_MS - 1,
  }), base + SESSION_ABSOLUTE_TTL_MS);

  let currentTime = base;
  const openidClient = createFakeOpenidClient();
  const { service, baseUrl } = await startService(t, {
    openidClient,
    now: () => currentTime,
  });
  const { cookies } = await authenticate(baseUrl, openidClient);
  currentTime += SESSION_IDLE_TTL_MS;
  const expiredResponse = await fetch(`${baseUrl}/csrf-token`, {
    headers: { Cookie: cookieHeader(cookies) },
  });
  assert.equal(expiredResponse.status, 401);
  assert.equal((await allStoredSessions(service.sessionStore)).length, 0);
});
