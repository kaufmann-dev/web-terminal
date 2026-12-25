'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createWebTerminal, SESSION_IDLE_TTL_MS, SESSION_ABSOLUTE_TTL_MS } = require('../app');
const { createTranscriptionService, MAX_VOICE_BYTES, VoiceError } = require('../voice-transcription');
const { authenticate, cookieHeader, oidcServiceOptions } = require('./oidc-test-helpers');

const deferred = () => Promise.withResolvers();
const signal = () => new AbortController().signal;

async function fixture(t, options = {}) {
  const transcription = Object.hasOwn(options, 'transcription') ? options.transcription : {
    available: true,
    transcribe: options.transcribe || (async () => 'hi there'),
  };
  const config = oidcServiceOptions({ sessionManager: { shutdown: async () => {} }, ...options, transcription });
  const app = createWebTerminal(config);
  await app.start({ port: 0, host: '127.0.0.1' });
  t.after(() => app.stop());
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const { cookies, csrfToken } = await authenticate(url, config.openidClient);
  const headers = { Cookie: cookieHeader(cookies), 'CSRF-Token': csrfToken, 'Content-Type': 'audio/webm;codecs=opus' };
  const post = (overrides = {}) => fetch(`${url}/api/voice/transcriptions`, {
    method: 'POST', headers, body: Buffer.from('recording'), ...overrides });
  const sessions = () => new Promise((resolve, reject) => app.sessionStore.all((err, all) =>
    err ? reject(err) : resolve(Object.values(all))));
  return { app, url, headers, post, sessions };
}

const recording = (overrides = {}) => ({ audio: Buffer.from('audio'), type: 'audio/webm', signal: signal(), ...overrides });

function service(fetchImpl, options = {}) {
  const logs = [];
  return { logs, ...createTranscriptionService({ apiKey: 'secret', fetchImpl,
    log: (message) => logs.push(message), ...options }) };
}

test('ElevenLabs receives the exact Scribe settings and the recording as made, and the text is cleaned', async () => {
  const s = service(async (url, init) => {
    assert.equal(url, 'https://api.elevenlabs.io/v1/speech-to-text');
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { 'xi-api-key': 'secret' });
    const { file, ...settings } = Object.fromEntries(init.body);
    assert.equal(file.type, 'audio/mp4;codecs=mp4a.40.2');
    assert.equal(file.name, 'recording.m4a');
    assert.equal(await file.text(), 'audio');
    assert.deepEqual(settings, { model_id: 'scribe_v3', no_verbatim: 'true', tag_audio_events: 'false',
      diarize: 'false', timestamps_granularity: 'none' });
    return Response.json({ text: ' \tHello\r\nworld\x1b\x00\u0085\t! ' });
  }, { apiKey: ' secret\n' });
  assert.equal(s.available, true);
  assert.equal(await s.transcribe(recording({ type: 'audio/mp4;codecs=mp4a.40.2' })), 'Hello world !');
  assert.equal(await service(async () => Response.json({ text: '' })).transcribe(recording()), '');
  assert.deepEqual(s.logs, []);
});

test('provider errors are explained, logged without their content, and never retried or passed on as 401', async () => {
  for (const [status, detail, expected, message] of [
    [400, { status: 'invalid_audio' }, 400, 'Audio could not be transcribed. Record again.'],
    [422, [{ msg: 'private' }], 400, 'Audio could not be transcribed. Record again.'],
    [401, { status: 'invalid_api_key', message: 'private' }, 502, 'ElevenLabs rejected the API key.'],
    [401, { status: 'quota_exceeded' }, 502, 'The ElevenLabs credits are used up.'],
    [402, { code: 'payment_required' }, 502, 'The ElevenLabs credits are used up.'],
    [429, { code: 'private text\n' }, 429, 'ElevenLabs is busy. Try again later.'],
    [500, undefined, 502, 'ElevenLabs is unavailable. Try again later.'],
  ]) {
    let calls = 0;
    const s = service(async () => { calls++; return Response.json({ detail }, { status }); });
    await assert.rejects(s.transcribe(recording()), { status: expected, message });
    assert.equal(calls, 1);
    assert.equal(s.logs.length, 1);
    assert.match(s.logs[0], new RegExp(`answered ${status} \\(`));
    assert.doesNotMatch(s.logs[0], /private/);
  }
  const html = service(async () => new Response('<h1>private</h1>', { status: 503 }));
  await assert.rejects(html.transcribe(recording()), { status: 502 });
  assert.deepEqual(html.logs, ['Voice transcription failed: ElevenLabs answered 503 (unknown reason).']);
  for (const answer of [() => new Response('not JSON'), () => Response.json({ wrong: true }),
    () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); }]) {
    const s = service(async () => answer());
    await assert.rejects(s.transcribe(recording()), { status: 502 });
    assert.equal(s.logs.length, 1);
  }
});

test('a slow answer times out and a canceled recording stops the request', async () => {
  const waiting = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  });
  // The timer of AbortSignal.timeout alone does not keep the process running.
  const alive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(service(waiting, { timeoutMs: 10 }).transcribe(recording()),
      { status: 504, message: 'Transcription timed out. Record again.' });
  } finally {
    clearInterval(alive);
  }
  const abort = new AbortController();
  const s = service(waiting);
  const pending = s.transcribe(recording({ signal: abort.signal }));
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(s.logs, []);
});

test('voice auth and CSRF precede parsing, uploads validate, and only submissions extend activity', async (t) => {
  let now = Date.now();
  const types = [];
  const f = await fixture(t, { now: () => now, transcribe: async ({ audio, type }) => {
    assert.equal(audio.toString(), 'recording');
    types.push(type);
    return 'hi there';
  } });
  const initial = (await f.sessions())[0];
  now += 5000;
  assert.equal((await fetch(`${f.url}/api/voice`)).status, 401);
  const config = await fetch(`${f.url}/api/voice`, { headers: f.headers });
  assert.equal(config.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await config.json(), { available: true, maxBytes: MAX_VOICE_BYTES, maxDurationMs: 300000 });
  assert.equal((await f.sessions())[0].lastActivityAt, initial.lastActivityAt);
  assert.equal((await f.post({ headers: { 'Content-Type': 'application/json' }, body: '{invalid' })).status, 401);
  assert.equal((await f.post({ headers: { Cookie: f.headers.Cookie, 'Content-Type': 'application/json' }, body: '{invalid' })).status, 403);
  for (const type of ['application/json', 'audio/wav', 'video/mp4', 'audio/webm;evil=value']) {
    assert.equal((await f.post({ headers: { ...f.headers, 'Content-Type': type } })).status, 415);
  }
  assert.equal((await f.post({ headers: { ...f.headers, 'Content-Encoding': 'gzip' } })).status, 415);
  for (const suffix of ['/api/voice/transcriptions/', '/API/VOICE/TRANSCRIPTIONS']) {
    const response = await fetch(f.url + suffix, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{invalid' });
    assert.equal(response.status, 401);
    const oversized = await fetch(f.url + suffix, { method: 'POST',
      headers: f.headers, body: Buffer.alloc(MAX_VOICE_BYTES + 1) });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), { error: 'Recording exceeds the 10 MiB limit.' });
  }
  assert.equal((await f.post({ body: '' })).status, 400);
  assert.equal((await f.post({ body: Buffer.alloc(MAX_VOICE_BYTES + 1) })).status, 413);
  assert.equal((await f.sessions())[0].lastActivityAt, initial.lastActivityAt);
  const accepted = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const type of accepted) {
    const response = await f.post({ headers: { ...f.headers, 'Content-Type': type } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: 'hi there' });
  }
  assert.deepEqual(types, accepted);
  assert.equal((await f.sessions())[0].lastActivityAt, now);
  now += SESSION_IDLE_TTL_MS;
  assert.equal((await f.post()).status, 401);
  assert.equal(types.length, accepted.length);
});

test('a missing API key turns dictation off without blocking startup', async (t) => {
  const f = await fixture(t, { elevenlabsApiKey: ' ', transcription: undefined });
  assert.equal((await (await fetch(`${f.url}/api/voice`, { headers: f.headers })).json()).available, false);
  const response = await f.post();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Dictation is not set up.' });
});

test('one request per login, disconnect cancellation, bookkeeping cleanup and fixed processing activity', async (t) => {
  let now = Date.now();
  let entered = deferred();
  let finish = deferred();
  let requestSignal;
  const f = await fixture(t, { now: () => now, transcribe: async (args) => {
    requestSignal = args.signal;
    entered.resolve();
    return new Promise((resolve, reject) => {
      finish.promise.then(resolve);
      requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
    });
  } });
  now += 1000;
  const submissionTime = now;
  const client = new AbortController();
  const pending = f.post({ signal: client.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await entered.promise;
  assert.equal((await f.sessions())[0].lastActivityAt, submissionTime);
  assert.equal((await f.post()).status, 429);
  const transcriptionCanceled = new Promise((resolve) => requestSignal.addEventListener('abort', resolve, { once: true }));
  client.abort();
  await rejected;
  await transcriptionCanceled;
  entered = deferred(); finish = deferred();
  const next = f.post();
  await entered.promise;
  now += 30000;
  finish.resolve('done');
  assert.equal((await next).status, 200);
  assert.equal((await f.sessions())[0].lastActivityAt, submissionTime);
});

test('transcription errors release request slots and absolute expiry remains bounded', async (t) => {
  let now = Date.now();
  const f = await fixture(t, { now: () => now, transcribe: async () => { throw new VoiceError(504, 'Transcription timed out. Record again.'); } });
  for (let day = 1; day < 7; day++) {
    now += SESSION_IDLE_TTL_MS - 1000;
    assert.equal((await f.post()).status, 504);
  }
  const login = (await f.sessions())[0];
  now = login.loginAt + SESSION_ABSOLUTE_TTL_MS;
  assert.equal((await f.post()).status, 401);
});

test('logout aborts active transcription without recreating the login session', async (t) => {
  const entered = deferred();
  const f = await fixture(t, { transcribe: async ({ signal: requestSignal }) => new Promise((_resolve, reject) => {
    requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
    entered.resolve();
  }) });
  const pending = f.post();
  await entered.promise;
  assert.equal((await fetch(`${f.url}/logout`, { method: 'POST', headers: f.headers })).status, 200);
  assert.equal((await pending).status, 409);
  assert.deepEqual(await f.sessions(), []);
  assert.equal((await f.post()).status, 401);
});

test('stopping the application cancels an active transcription', async (t) => {
  const entered = deferred();
  const canceled = deferred();
  const f = await fixture(t, { transcribe: async ({ signal: requestSignal }) => new Promise((_resolve, reject) => {
    requestSignal.addEventListener('abort', () => { reject(requestSignal.reason); canceled.resolve(); }, { once: true });
    entered.resolve();
  }) });
  const pending = f.post().catch(() => {});
  await entered.promise;
  await Promise.all([f.app.stop(), canceled.promise, pending]);
});
