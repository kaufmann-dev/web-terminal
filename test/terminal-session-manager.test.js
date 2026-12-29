'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const {
  PAUSE_OUTPUT_BYTES,
  SOCKET_CLOSE_CODES,
  TerminalSessionManager,
  cleanTerminalTitle,
  isValidTerminalSize,
  listLinuxSessionPids,
  readLinuxForeground,
  writeTerminal,
} = require('../terminal-session-manager');
const { isValidTerminalSessionId } = require('../app');

// Session managers keep their previews in the temporary folder.
const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'session-manager-test-'));
process.env.TMPDIR = temporary;
test.after(() => fs.rmSync(temporary, { recursive: true, force: true }));

class FakePty {
  constructor(pid = 41000) {
    this.pid = pid;
    this.writes = [];
    this.resizes = [];
    this.signals = [];
    this.dataListeners = new Set();
    this.exitListeners = new Set();
    this.paused = false;
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  onData(listener) {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener) {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  emitData(data) {
    for (const listener of this.dataListeners) listener(data);
  }

  emitExit(event = { exitCode: 0, signal: 0 }) {
    for (const listener of [...this.exitListeners]) listener(event);
  }

  write(data) {
    this.writes.push(data);
  }

  resize(cols, rows) {
    this.resizes.push({ cols, rows });
  }

  kill(signal) {
    this.signals.push(signal);
  }
}

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
    this.closed = null;
  }

  send(data, options = {}) {
    this.sent.push({ data, binary: Boolean(options.binary) });
  }

  close(code, reason) {
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason || ''));
  }
}

function createFakeManager(overrides = {}) {
  const ptys = [];
  const manager = new TerminalSessionManager({
    terminalEnvironment: { TERM: 'xterm-256color' },
    terminalWorkdir: process.cwd(),
    bashRcPath: '/dev/null',
    killTimeoutMs: 5,
    spawnPty: () => {
      const pty = new FakePty(41000 + ptys.length);
      ptys.push(pty);
      return pty;
    },
    listSessionPids: () => [],
    logger: { error() {}, warn() {} },
    ...overrides,
  });
  return { manager, ptys };
}

function binaryMessages(socket) {
  return socket.sent.filter((message) => message.binary).map((message) => message.data);
}

test('validates terminal session IDs and dimensions', () => {
  assert.equal(isValidTerminalSessionId('0a1b2c3d'), true);
  assert.equal(isValidTerminalSessionId('main'), false);
  assert.equal(isValidTerminalSessionId('0A1B2C3D'), false);
  assert.equal(isValidTerminalSessionId('0a1b2c3'), false);
  assert.equal(isValidTerminalSessionId('0a1b2c3d4'), false);
  assert.equal(isValidTerminalSize(2, 1), true);
  assert.equal(isValidTerminalSize(500, 200), true);
  assert.equal(isValidTerminalSize(1, 24), false);
  assert.equal(isValidTerminalSize(80.5, 24), false);
});

test('creates sessions under distinct generated IDs', async () => {
  const { manager } = createFakeManager();
  const first = manager.createSession();
  const second = manager.createSession();
  assert.match(first.id, /^[0-9a-f]{8}$/);
  assert.notEqual(first.id, second.id);
  await manager.shutdown();
});

test('starts a session in the folder of the current one, else in the work directory', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-cwd-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const directories = [];
  let current = directory;
  const { manager } = createFakeManager({
    spawnPty: (file, args, options) => {
      directories.push(options.cwd);
      return new FakePty(41000 + directories.length);
    },
    readForeground: () => (current ? { group: 1, program: 'bash', directory: current } : null),
  });
  const { id } = manager.createSession();
  manager.createSession(id);
  manager.createSession('ffffffff');
  current = `${directory}/gone (deleted)`;
  manager.createSession(id);
  current = null;
  manager.createSession(id);
  const workdir = process.cwd();
  assert.deepEqual(directories, [workdir, directory, workdir, workdir, workdir]);

  current = workdir;
  assert.equal(manager.createSession(id, directory).directory, directory);
  assert.equal(directories.at(-1), directory, 'a chosen folder comes first');
  await manager.shutdown();
});

test('orders PTY output, restores snapshots, and streams live bytes', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  ptys[0].emitData('first\r\n');
  ptys[0].emitData('second');
  await session.queue;

  const socket = new FakeSocket();
  assert.equal(await manager.attachClient(id, socket, 'login-1', 80, 24), true);
  const snapshot = binaryMessages(socket)[0].toString('utf8');
  assert.match(snapshot, /first/);
  assert.match(snapshot, /second/);

  const restored = new Terminal({
    allowProposedApi: true,
    cols: 80,
    rows: 24,
    scrollback: 10000,
  });
  const restoredSerializer = new SerializeAddon();
  restored.loadAddon(restoredSerializer);
  await writeTerminal(restored, snapshot);
  assert.match(restoredSerializer.serialize(), /first\r\nsecond/);
  restored.dispose();

  ptys[0].emitData('A');
  ptys[0].emitData('B');
  await session.queue;
  assert.deepEqual(
    binaryMessages(socket).slice(1).map((data) => data.toString('utf8')),
    ['AB'],
  );
  await manager.deleteSession(id);
});

test('snapshots keep the mouse report format and a hidden cursor', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  const restore = async () => {
    const socket = new FakeSocket();
    await manager.attachClient(id, socket, 'login-1', 80, 24);
    const restored = new Terminal({ allowProposedApi: true, cols: 80, rows: 24 });
    await writeTerminal(restored, binaryMessages(socket)[0].toString('utf8'));
    const { coreMouseService, coreService } = restored._core;
    const modes = [restored.modes.mouseTrackingMode, coreMouseService.activeEncoding, coreService.isCursorHidden];
    restored.dispose();
    return modes;
  };

  ptys[0].emitData('\x1b[?1003h\x1b[?1006h\x1b[?25l');
  await session.queue;
  assert.deepEqual(await restore(), ['any', 'SGR', true]);

  ptys[0].emitData('\x1b[?1016h');
  await session.queue;
  assert.deepEqual(await restore(), ['any', 'SGR_PIXELS', true]);

  ptys[0].emitData('\x1b[?1003l\x1b[?1016l\x1b[?25h');
  await session.queue;
  assert.deepEqual(await restore(), ['none', 'DEFAULT', false]);
  await manager.deleteSession(id);
});

test('a slow browser and a flood pause the program instead of growing or disconnecting', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  const [pty] = ptys;

  pty.emitData('x'.repeat(PAUSE_OUTPUT_BYTES + 1));
  assert.equal(pty.paused, true, 'the headless terminal has not caught up yet');
  await session.queue;
  assert.equal(pty.paused, false);

  // A reconnect snapshot larger than the limit is delivered whole; only later output waits.
  const snapshot = 'x'.repeat(2 * PAUSE_OUTPUT_BYTES);
  session.serializeAddon.serialize = () => snapshot;
  const socket = new FakeSocket();
  assert.equal(await manager.attachClient(id, socket, 'login-1', 80, 24), true);
  assert.equal(binaryMessages(socket)[0].toString('utf8'), snapshot);
  pty.emitData('after restore');
  await session.queue;
  assert.equal(pty.paused, true);
  assert.equal(socket.closed, null);

  manager.confirmOutput(id, new FakeSocket(), snapshot.length);
  assert.equal(pty.paused, true, 'only the attached browser can confirm output');
  manager.confirmOutput(id, socket, snapshot.length);
  assert.equal(pty.paused, false);

  // A browser that goes away must not leave the program blocked.
  pty.emitData('x'.repeat(PAUSE_OUTPUT_BYTES + 1));
  await session.queue;
  assert.equal(pty.paused, true);
  manager.detachClient(id, socket);
  assert.equal(pty.paused, false);
  await manager.deleteSession(id);
});

test('bounds the headless scrollback at 10,000 lines', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  const lines = Array.from({ length: 10050 }, (_, index) => `line-${String(index).padStart(5, '0')}`);
  ptys[0].emitData(`${lines.join('\r\n')}\r\n`);
  await session.queue;

  assert.ok(session.terminal.buffer.normal.length <= 10024);
  const snapshot = session.serializeAddon.serialize({ scrollback: 10000 });
  assert.doesNotMatch(snapshot, /line-00000/);
  assert.match(snapshot, /line-10049/);
  await manager.deleteSession(id);
});

test('keeps a PTY alive across browser disconnect and includes detached output on reconnect', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const firstSocket = new FakeSocket();
  await manager.attachClient(id, firstSocket, 'login-1', 80, 24);
  assert.equal(manager.detachClient(id, firstSocket), true);
  assert.equal(ptys[0].signals.length, 0);
  assert.equal(manager.hasSession(id), true);

  ptys[0].emitData('completed while disconnected\r\n');
  await manager.sessions.get(id).queue;
  const secondSocket = new FakeSocket();
  await manager.attachClient(id, secondSocket, 'login-1', 80, 24);
  assert.match(binaryMessages(secondSocket)[0].toString('utf8'), /completed while disconnected/);
  await manager.deleteSession(id);
});

test('headless terminal answers device queries only while no browser is ready', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  ptys[0].emitData('\x1b[5n');
  await session.queue;
  assert.equal(ptys[0].writes.at(-1), '\x1b[0n');

  const socket = new FakeSocket();
  await manager.attachClient(id, socket, 'login-1', 80, 24);
  const writeCount = ptys[0].writes.length;
  ptys[0].emitData('\x1b[5n');
  await session.queue;
  assert.equal(ptys[0].writes.length, writeCount);
  await manager.deleteSession(id);
});

test('newest client replaces the previous client and owns input', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const firstSocket = new FakeSocket();
  const secondSocket = new FakeSocket();
  await manager.attachClient(id, firstSocket, 'login-1', 80, 24);
  await manager.attachClient(id, secondSocket, 'login-2', 100, 30);

  assert.equal(firstSocket.closed.code, SOCKET_CLOSE_CODES.REPLACED);
  assert.equal(manager.writeInput(id, firstSocket, 'old'), false);
  assert.equal(manager.writeInput(id, secondSocket, 'new'), true);
  assert.equal(ptys[0].writes.at(-1), 'new');
  assert.deepEqual(ptys[0].resizes.at(-1), { cols: 100, rows: 30 });
  await manager.deleteSession(id);
});

test('natural shell exit removes the session and notifies the client', async () => {
  const { manager, ptys } = createFakeManager();
  const { id } = manager.createSession();
  const socket = new FakeSocket();
  await manager.attachClient(id, socket, 'login-1', 80, 24);
  const session = manager.sessions.get(id);
  ptys[0].emitExit({ exitCode: 7, signal: 0 });
  await session.exitPromise;
  await session.queue;

  assert.equal(manager.hasSession(id), false);
  assert.equal(socket.closed.code, SOCKET_CLOSE_CODES.SESSION_ENDED);
  const exitMessage = socket.sent
    .filter((message) => !message.binary)
    .map((message) => JSON.parse(message.data))
    .find((message) => message.type === 'exit');
  assert.deepEqual(exitMessage, { type: 'exit', exitCode: 7, signal: 0 });
});

test('destructive deletion signals every process in the Linux PTY session', async () => {
  const signaled = [];
  const { manager, ptys } = createFakeManager({
    listSessionPids: () => [41000, 41001, 41002],
    signalProcess: (pid, signal) => signaled.push({ pid, signal }),
  });
  const { id } = manager.createSession();
  const originalKill = ptys[0].kill.bind(ptys[0]);
  ptys[0].kill = (signal) => {
    originalKill(signal);
    ptys[0].emitExit({ exitCode: 0, signal: 1 });
  };

  assert.equal(await manager.deleteSession(id), true);
  assert.deepEqual(signaled, [
    { pid: 41001, signal: 'SIGHUP' },
    { pid: 41002, signal: 'SIGHUP' },
    { pid: 41000, signal: 'SIGHUP' },
  ]);
});

test('destructive deletion escalates a stubborn PTY session to SIGKILL', async () => {
  const signaled = [];
  const { manager, ptys } = createFakeManager({
    listSessionPids: () => [41000, 41001],
    signalProcess: (pid, signal) => signaled.push({ pid, signal }),
  });
  const { id } = manager.createSession();
  await manager.deleteSession(id);

  assert.deepEqual(ptys[0].signals, ['SIGHUP', 'SIGKILL']);
  assert.ok(signaled.some(({ signal }) => signal === 'SIGHUP'));
  assert.ok(signaled.some(({ signal }) => signal === 'SIGKILL'));
});

test('lists each session with its foreground program and home-relative directory', () => {
  const directories = { 41000: '/code', 41001: '/code/projects/app', 41002: '/codex', 41004: '/' };
  const { manager } = createFakeManager({
    terminalEnvironment: { HOME: '/code' },
    readForeground: (pid) => (pid === 41003
      ? null
      : { group: pid, program: 'bash', directory: directories[pid] }),
  });
  const ids = Array.from({ length: 5 }, () => manager.createSession().id);

  assert.deepEqual(manager.listSessions().map(({ previews, ...session }) => session), [
    { id: ids[0], name: null, label: '~', program: 'bash', directory: '~' },
    { id: ids[1], name: null, label: 'app', program: 'bash', directory: '~/projects/app' },
    { id: ids[2], name: null, label: 'codex', program: 'bash', directory: '/codex' },
    { id: ids[3], name: null, label: 'shell', program: null, directory: null },
    { id: ids[4], name: null, label: '/', program: 'bash', directory: '/' },
  ]);
  assert.equal(manager.getSessionDirectory(ids[0]), '/code');
  assert.equal(manager.getSessionDirectory(ids[1]), '/code/projects/app');
  assert.equal(manager.getSessionDirectory(ids[3]), null);
  assert.equal(manager.getSessionDirectory('missing'), null);
});

test('each session has a previews folder that ends with it', async () => {
  const environments = [];
  const ptys = [];
  const { manager } = createFakeManager({
    terminalEnvironment: { TERM: 'xterm-256color', WEB_TERMINAL_PREVIEWS: '/foreign' },
    spawnPty: (_file, _args, { env }) => {
      if (ptys.length === 3) throw new Error('No PTY left.');
      environments.push(env);
      ptys.push(new FakePty(41000 + ptys.length));
      return ptys.at(-1);
    },
  });
  const ids = Array.from({ length: 3 }, () => manager.createSession().id);
  const folders = environments.map((env) => env.WEB_TERMINAL_PREVIEWS);
  const root = path.dirname(folders[0]);
  assert.deepEqual(folders, ids.map((id) => path.join(root, id)));
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(folders[0]).mode & 0o777, 0o700);

  fs.writeFileSync(path.join(folders[0], 'one.png'), '');
  fs.writeFileSync(path.join(folders[0], 'two.html'), '');
  fs.writeFileSync(path.join(folders[0], '.hidden'), '');
  fs.mkdirSync(path.join(folders[0], 'folder'));
  fs.rmSync(folders[1], { recursive: true });
  assert.deepEqual(manager.listSessions().map(({ previews }) => previews), [
    { directory: folders[0], count: 2 },
    { directory: folders[1], count: 0 },
    { directory: folders[2], count: 0 },
  ]);

  assert.throws(() => manager.createSession(), /No PTY left/);
  await Promise.all(manager.previewRemovals);
  assert.deepEqual(fs.readdirSync(root).sort(), [ids[0], ids[2]].sort());

  await manager.deleteSession(ids[0]);
  await Promise.all(manager.previewRemovals);
  assert.equal(fs.existsSync(folders[0]), false);
  ptys[2].emitExit();
  await manager.sessions.get(ids[2])?.queue;
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all(manager.previewRemovals);
  assert.equal(fs.existsSync(folders[2]), false, 'a shell that exits by itself');

  await manager.shutdown();
  assert.equal(fs.existsSync(root), false);
});

test('a session keeps the name and position the user gives it', () => {
  const { manager } = createFakeManager({
    readForeground: (pid) => ({ group: pid, program: 'bash', directory: '/srv/app' }),
  });
  const [a, b, c] = Array.from({ length: 3 }, () => manager.createSession().id);
  const order = () => manager.listSessions().map(({ id }) => id);

  assert.equal(manager.updateSession(c, { name: '  Web\n server ' }), true);
  const { previews, ...named } = manager.listSessions()[2];
  assert.deepEqual(named, {
    id: c, name: 'Web server', label: 'Web server', program: 'bash', directory: '/srv/app',
  });
  manager.updateSession(c, { position: 0 });
  assert.deepEqual(order(), [c, a, b]);
  manager.updateSession(c, { position: 1 });
  assert.deepEqual(order(), [a, c, b]);
  manager.updateSession(a, { position: 99 });
  assert.deepEqual(order(), [c, b, a]);
  assert.equal(manager.listSessions()[0].name, 'Web server');

  manager.updateSession(c, { name: ' ' });
  assert.equal(manager.listSessions()[0].label, 'app');
  assert.equal(manager.updateSession('missing', { name: 'x' }), false);
});

test('labels a session with a program title only while its process group is in the foreground', async () => {
  let group = 50001;
  const { manager, ptys } = createFakeManager({
    terminalEnvironment: { HOME: '/code' },
    readForeground: () => ({ group, program: 'claude', directory: '/code/projects/app' }),
  });
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);

  ptys[0].emitData('\x1b]0;✳ Fix login bug\x07');
  await session.queue;
  assert.equal(manager.listSessions()[0].label, 'Fix login bug');

  group = ptys[0].pid;
  assert.equal(manager.listSessions()[0].label, 'app');

  group = 50002;
  assert.equal(manager.listSessions()[0].label, 'app');

  ptys[0].emitData('\x1b]2;bash\x07');
  await session.queue;
  group = ptys[0].pid;
  assert.equal(manager.listSessions()[0].label, 'app');
  await manager.deleteSession(id);
});

test('reports theme changes only to the foreground program that asked for them', async () => {
  let group;
  const { manager, ptys } = createFakeManager({
    readForeground: () => ({ group, program: 'claude', directory: '/' }),
  });
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  const [pty] = ptys;
  const emit = async (data) => {
    pty.emitData(data);
    await session.queue;
  };
  const reports = () => pty.writes.splice(0);
  const socket = new FakeSocket();
  await manager.attachClient(id, socket, 'login-1', 80, 24);
  manager.setTheme(id, socket, 'dark');

  group = pty.pid;
  await emit('\x1b[?2031h');
  manager.setTheme(id, socket, 'light');
  assert.deepEqual(reports(), [], 'the shell is never told');

  group = 50001;
  await emit('\x1b[?1004;2031h');
  assert.equal(session.terminal.modes.sendFocusMode, true, 'other modes in the sequence still apply');
  manager.setTheme(id, socket, 'light');
  assert.deepEqual(reports(), [], 'the program already read this theme');
  manager.setTheme(id, socket, 'dark');
  manager.setTheme(id, new FakeSocket(), 'light');
  assert.deepEqual(reports(), ['\x1b[?997;1n']);

  group = pty.pid;
  manager.setTheme(id, socket, 'light');
  assert.deepEqual(reports(), [], 'the program is not in the foreground');
  group = 50001;
  manager.detachClient(id, socket);
  const nextSocket = new FakeSocket();
  await manager.attachClient(id, nextSocket, 'login-1', 80, 24);
  manager.setTheme(id, nextSocket, 'light');
  assert.deepEqual(reports(), ['\x1b[?997;2n'], 'a missed change is reported on return');

  await emit('\x1b[?2031l');
  manager.setTheme(id, nextSocket, 'dark');
  assert.deepEqual(reports(), []);

  manager.detachClient(id, nextSocket);
  await emit('\x1b[?2031h');
  await manager.attachClient(id, socket, 'login-1', 80, 24);
  manager.setTheme(id, socket, 'dark');
  assert.deepEqual(reports(), ['\x1b[?997;1n'], 'a program started without a browser could not read the theme');
  await manager.deleteSession(id);
});

test('cleans program titles for display', () => {
  assert.equal(cleanTerminalTitle('✳ Fix login bug'), 'Fix login bug');
  assert.equal(cleanTerminalTitle('⠂  Review\u0007 the\tPR  '), 'Review the PR');
  assert.equal(cleanTerminalTitle('x'.repeat(100)), 'x'.repeat(80));
  assert.equal(cleanTerminalTitle(' ✳ '), null);
  assert.equal(cleanTerminalTitle(''), null);
});

test('names Node foreground processes after their title or script', (t) => {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  t.after(() => fs.rmSync(procRoot, { recursive: true, force: true }));
  const writeProcess = (pid, { stat, comm, cmdline }) => {
    const directory = path.join(procRoot, String(pid));
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'stat'), stat || `${pid} (bash) S 1 ${pid} ${pid} 34816 ${pid + 1} 0`);
    fs.writeFileSync(path.join(directory, 'comm'), `${comm}\n`);
    fs.writeFileSync(path.join(directory, 'cmdline'), cmdline);
    fs.symlinkSync('/code/app', path.join(directory, 'cwd'));
  };
  writeProcess(100, { comm: 'bash', cmdline: '/bin/bash\0-i\0' });
  writeProcess(101, { comm: 'MainThread', cmdline: 'node\0--no-warnings\0/app/node_modules/.bin/codex\0' });
  writeProcess(200, { comm: 'bash', cmdline: '/bin/bash\0-i\0' });
  writeProcess(201, { comm: 'MainThread', cmdline: 'npm run dev\0\0\0' });
  writeProcess(300, { stat: '300 (bash) S 1 300 300 34816 -1 0', comm: 'bash', cmdline: '/bin/bash\0' });

  assert.deepEqual(readLinuxForeground(100, procRoot), { group: 101, program: 'codex', directory: '/code/app' });
  assert.deepEqual(readLinuxForeground(200, procRoot), { group: 201, program: 'npm', directory: '/code/app' });
  assert.deepEqual(readLinuxForeground(300, procRoot), { group: 300, program: 'bash', directory: '/code/app' });
  assert.equal(readLinuxForeground(999, procRoot), null);
});

test('real node-pty session reports its foreground program and directory', {
  skip: process.platform !== 'linux',
  timeout: 10000,
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'test'));
  const manager = new TerminalSessionManager({
    terminalEnvironment: { ...process.env, HOME: home, TERM: 'xterm-256color' },
    terminalWorkdir: home,
    bashRcPath: '/dev/null',
    killTimeoutMs: 2000,
    logger: { error() {}, warn() {} },
  });
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  session.ptyProcess.write('cd test && sleep 30\n');

  let listed;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    [listed] = manager.listSessions();
    if (listed.program === 'sleep') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const directory = manager.getSessionDirectory(id);
  await manager.deleteSession(id);
  delete listed.previews;
  assert.deepEqual(listed, { id, name: null, label: 'test', program: 'sleep', directory: '~/test' });
  assert.equal(directory, path.join(home, 'test'));
  assert.equal(manager.getSessionDirectory(id), null);
});

// A killed orphan stays a zombie where nothing reaps it, for example without an init as PID 1.
function isRunning(pid) {
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

test('real node-pty deletion terminates a foreground child process', {
  skip: process.platform !== 'linux',
  timeout: 10000,
}, async () => {
  const manager = new TerminalSessionManager({
    terminalEnvironment: { ...process.env, TERM: 'xterm-256color' },
    terminalWorkdir: process.cwd(),
    bashRcPath: '/dev/null',
    killTimeoutMs: 2000,
    logger: { error() {}, warn() {} },
  });
  const { id } = manager.createSession();
  const session = manager.sessions.get(id);
  session.ptyProcess.write('sleep 30\n');

  let processIds = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    processIds = listLinuxSessionPids(session.ptyProcess.pid);
    if (processIds.length > 1) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(processIds.length > 1, 'expected a foreground sleep process in the PTY session');
  await manager.deleteSession(id);

  // Deletion ends with the shell; the kernel may need a moment longer for the other signaled processes.
  for (let attempt = 0; attempt < 20 && processIds.some(isRunning); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(processIds.filter(isRunning), []);
});
