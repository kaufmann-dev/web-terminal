'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodePty = require('node-pty');
const { Terminal: HeadlessTerminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const INITIAL_COLS = 80;
const INITIAL_ROWS = 24;
const MAX_COLS = 500;
const MAX_ROWS = 200;
const MIN_COLS = 2;
const MIN_ROWS = 1;
const MAX_SCROLLBACK = 10000;
const THEME_REPORT_MODE = 2031;
// Output not yet parsed by the headless terminal or not yet confirmed as displayed by the browser.
// Above the first mark the PTY is not read, so the kernel blocks the program, as it would for any
// terminal that cannot keep up, and Ctrl+C takes effect without a backlog to print first.
const PAUSE_OUTPUT_BYTES = 256 * 1024;
const RESUME_OUTPUT_BYTES = 64 * 1024;
const MAX_LABEL_LENGTH = 80;

const SOCKET_CLOSE_CODES = Object.freeze({
  PROTOCOL_ERROR: 4000,
  REPLACED: 4001,
  AUTH_EXPIRED: 4002,
  SESSION_ENDED: 4003,
  LOGGED_OUT: 4004,
});

function isValidTerminalSize(cols, rows) {
  return Number.isInteger(cols)
    && Number.isInteger(rows)
    && cols >= MIN_COLS
    && cols <= MAX_COLS
    && rows >= MIN_ROWS
    && rows <= MAX_ROWS;
}

function listLinuxSessionPids(sessionId, procRoot = '/proc') {
  const pids = [];

  for (const entry of fs.readdirSync(procRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) {
      continue;
    }

    try {
      const stat = fs.readFileSync(path.join(procRoot, entry.name, 'stat'), 'utf8');
      const commandEnd = stat.lastIndexOf(')');
      if (commandEnd === -1) {
        continue;
      }

      const fields = stat.slice(commandEnd + 2).trim().split(/\s+/);
      if (Number(fields[3]) === sessionId) {
        pids.push(Number(entry.name));
      }
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ESRCH') {
        throw err;
      }
    }
  }

  return pids;
}

function readLinuxForeground(shellPid, procRoot = '/proc') {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(shellPid), 'stat'), 'utf8');
    const commandEnd = stat.lastIndexOf(')');
    if (commandEnd === -1) {
      return null;
    }

    const foregroundPid = Number(stat.slice(commandEnd + 2).trim().split(/\s+/)[5]);
    const group = foregroundPid > 0 ? foregroundPid : shellPid;
    const pid = String(group);
    const directory = fs.readlinkSync(path.join(procRoot, pid, 'cwd'));
    let program = fs.readFileSync(path.join(procRoot, pid, 'comm'), 'utf8').trim();
    if (program === 'MainThread') {
      // Node renames its main thread; name it after its title or script instead.
      const args = fs.readFileSync(path.join(procRoot, pid, 'cmdline'), 'utf8').split('\0');
      const command = path.basename(args[0]).split(' ')[0];
      const script = command === 'node' ? args.slice(1).find((arg) => arg && !arg.startsWith('-')) : null;
      program = script ? path.basename(script) : command;
    }
    return program ? { group, program, directory } : null;
  } catch {
    return null;
  }
}

function signalLinuxSession(sessionId, signal, {
  listSessionPids = listLinuxSessionPids,
  signalProcess = process.kill.bind(process),
  logger = console,
} = {}) {
  let pids;
  try {
    pids = listSessionPids(sessionId);
  } catch (err) {
    logger.warn(`Unable to enumerate terminal process session ${sessionId}: ${err.message}`);
    pids = [sessionId];
  }

  const descendants = pids.filter((pid) => pid !== sessionId);
  const orderedPids = [...descendants, ...pids.filter((pid) => pid === sessionId)];

  for (const pid of orderedPids) {
    try {
      signalProcess(pid, signal);
    } catch (err) {
      if (err.code !== 'ESRCH') {
        logger.warn(`Unable to send ${signal} to terminal process ${pid}: ${err.message}`);
      }
    }
  }
}

function cleanLabel(value) {
  const text = value.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_LABEL_LENGTH).trim() || null;
}

// Programs set titles with arbitrary text; spinners and status glyphs often lead it.
function cleanTerminalTitle(title) {
  return cleanLabel(String(title).replace(/^[^\p{L}\p{N}]+/u, ''));
}

function folderLabel(directory) {
  if (!directory) {
    return null;
  }
  return directory === '~' || directory === '/' ? directory : path.posix.basename(directory);
}

// The serializer leaves out the mouse report format and a hidden cursor, and xterm has no public way
// to read them. Without the format, programs ignore the mouse after a reconnect.
function serializeMissingModes(terminal) {
  const { coreMouseService, coreService } = terminal._core;
  const mouseFormat = { SGR: '\x1b[?1006h', SGR_PIXELS: '\x1b[?1016h' }[coreMouseService.activeEncoding] ?? '';
  return mouseFormat + (coreService.isCursorHidden ? '\x1b[?25l' : '');
}

function countPreviews(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.')).length;
  } catch {
    return 0;
  }
}

function writeTerminal(terminal, data) {
  return new Promise((resolve) => terminal.write(data, resolve));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class TerminalSessionManager {
  constructor(options) {
    this.sessions = new Map();
    this.terminalEnvironment = { ...options.terminalEnvironment };
    this.terminalWorkdir = options.terminalWorkdir;
    this.bashPath = options.bashPath || '/bin/bash';
    this.bashRcPath = options.bashRcPath;
    this.killTimeoutMs = options.killTimeoutMs ?? 2000;
    this.spawnPty = options.spawnPty || nodePty.spawn;
    this.TerminalClass = options.TerminalClass || HeadlessTerminal;
    this.SerializeAddonClass = options.SerializeAddonClass || SerializeAddon;
    this.listSessionPids = options.listSessionPids || listLinuxSessionPids;
    this.readForeground = options.readForeground || readLinuxForeground;
    this.signalProcess = options.signalProcess || process.kill.bind(process);
    this.logger = options.logger || console;
    this.previewRoot = null;
    this.previewRemovals = new Set();
  }

  listSessions() {
    return [...this.sessions.values()].map((session) => {
      const foreground = session.exited ? null : this.readForeground(session.ptyProcess.pid);
      const directory = foreground ? this._displayPath(foreground.directory) : null;
      // A title belongs to the non-shell process group that was in the foreground when it was set.
      const title = foreground
        && session.title
        && foreground.group !== session.ptyProcess.pid
        && foreground.group === session.title.group
        ? session.title.text
        : null;
      return {
        id: session.id,
        name: session.name,
        label: session.name || title || folderLabel(directory) || 'shell',
        program: foreground ? foreground.program : null,
        directory,
        previews: { directory: session.previewDirectory, count: countPreviews(session.previewDirectory) },
      };
    });
  }

  // An empty name brings back the automatic label. Positions past the end mean the end.
  updateSession(id, { name, position }) {
    const session = this.sessions.get(id);
    if (!session) {
      return false;
    }
    if (name !== undefined) {
      session.name = cleanLabel(name);
    }
    if (position !== undefined) {
      const others = [...this.sessions].filter(([otherId]) => otherId !== id);
      this.sessions = new Map(others.toSpliced(position, 0, [id, session]));
    }
    return true;
  }

  hasSession(id) {
    return this.sessions.has(id);
  }

  getSessionDirectory(id) {
    const session = this.sessions.get(id);
    if (!session || session.exited) {
      return null;
    }
    return this.readForeground(session.ptyProcess.pid)?.directory ?? null;
  }

  // The new shell starts in the given folder, or else where the given session is. That folder may be deleted or
  // unreadable by now, and a shell that cannot enter its folder exits at once.
  createSession(currentSessionId, directory) {
    let cwd = directory ?? this.getSessionDirectory(currentSessionId) ?? this.terminalWorkdir;
    try {
      fs.accessSync(cwd, fs.constants.X_OK);
    } catch {
      cwd = this.terminalWorkdir;
    }

    let id;
    do {
      id = crypto.randomBytes(4).toString('hex');
    } while (this.sessions.has(id));

    const terminal = new this.TerminalClass({
      allowProposedApi: true,
      cols: INITIAL_COLS,
      rows: INITIAL_ROWS,
      scrollback: MAX_SCROLLBACK,
    });
    const serializeAddon = new this.SerializeAddonClass();
    terminal.loadAddon(serializeAddon);

    let previewDirectory;
    let ptyProcess;
    try {
      previewDirectory = this._createPreviewDirectory(id);
      ptyProcess = this.spawnPty(
        this.bashPath,
        ['--rcfile', this.bashRcPath, '-i'],
        {
          name: 'xterm-256color',
          cols: INITIAL_COLS,
          rows: INITIAL_ROWS,
          cwd,
          env: { ...this.terminalEnvironment, WEB_TERMINAL_PREVIEWS: previewDirectory },
          encoding: 'utf8',
        },
      );
    } catch (err) {
      terminal.dispose();
      if (previewDirectory) {
        this._removePreviews(previewDirectory);
      }
      throw err;
    }

    let resolveExit;
    const session = {
      id,
      terminal,
      serializeAddon,
      ptyProcess,
      previewDirectory,
      client: null,
      name: null,
      title: null,
      theme: null,
      themeReports: null,
      queue: Promise.resolve(),
      pendingOutput: '',
      paused: false,
      deleting: false,
      exited: false,
      disposed: false,
      exitPromise: new Promise((resolve) => {
        resolveExit = resolve;
      }),
      resolveExit,
      disposables: [],
    };

    session.disposables.push(terminal.onData((data) => {
      if (session.exited || (session.client && session.client.ready)) {
        return;
      }
      session.ptyProcess.write(data);
    }));

    session.disposables.push(terminal.onTitleChange((title) => {
      const text = cleanTerminalTitle(title);
      const foreground = text ? this.readForeground(ptyProcess.pid) : null;
      session.title = text && foreground ? { text, group: foreground.group } : null;
    }));

    // Mode 2031 asks for a report whenever the theme changes. The program reads the current theme
    // itself, which only a browser can answer.
    session.disposables.push(terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (params.includes(THEME_REPORT_MODE)) {
        const group = this.readForeground(ptyProcess.pid)?.group;
        session.themeReports = group && group !== ptyProcess.pid
          ? { group, theme: session.client?.ready ? session.theme : null }
          : null;
      }
      return false;
    }));
    session.disposables.push(terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (params.includes(THEME_REPORT_MODE)) {
        session.themeReports = null;
      }
      return false;
    }));

    session.disposables.push(ptyProcess.onData((data) => {
      session.pendingOutput += data;
      this._updateFlow(session);
      if (session.pendingOutput !== data) {
        return;
      }
      // Output arriving before this runs joins it, so a flood is parsed in large pieces.
      this._enqueue(session, async () => {
        if (session.disposed) {
          return;
        }
        const output = session.pendingOutput;
        session.pendingOutput = '';
        await writeTerminal(session.terminal, output);
        if (session.client && session.client.ready) {
          this._sendBinary(session, session.client, Buffer.from(output, 'utf8'));
        }
        this._updateFlow(session);
      });
    }));

    session.disposables.push(ptyProcess.onExit((event) => {
      this._handleExit(session, event);
    }));

    this.sessions.set(id, session);
    return { id, directory: cwd };
  }

  async attachClient(id, socket, loginSessionId, cols, rows) {
    const session = this.sessions.get(id);
    if (!session || session.exited || session.deleting) {
      return false;
    }
    if (!isValidTerminalSize(cols, rows)) {
      throw new RangeError('Invalid terminal dimensions.');
    }

    if (session.client && session.client.socket !== socket) {
      this._closeClient(
        session,
        session.client,
        SOCKET_CLOSE_CODES.REPLACED,
        'Terminal opened by another client.',
      );
    }

    const client = {
      socket,
      loginSessionId,
      ready: false,
      unconfirmedBytes: 0,
    };
    session.client = client;

    await this._enqueue(session, async () => {
      if (session.client !== client || session.exited || session.deleting) {
        return;
      }

      session.terminal.resize(cols, rows);
      session.ptyProcess.resize(cols, rows);
      const snapshot = session.serializeAddon.serialize({
        scrollback: MAX_SCROLLBACK,
        excludeAltBuffer: false,
      }) + serializeMissingModes(session.terminal);

      if (!this._sendJson(session, client, { type: 'snapshot' })) {
        return;
      }
      if (!this._sendBinary(session, client, Buffer.from(snapshot, 'utf8'))) {
        return;
      }
      if (!this._sendJson(session, client, { type: 'ready' })) {
        return;
      }
      client.ready = true;
    });

    return session.client === client && client.ready;
  }

  detachClient(id, socket) {
    const session = this.sessions.get(id);
    if (session && session.client && session.client.socket === socket) {
      session.client = null;
      this._updateFlow(session);
      return true;
    }
    return false;
  }

  confirmOutput(id, socket, bytes) {
    const session = this._getReadySessionForSocket(id, socket);
    if (session) {
      session.client.unconfirmedBytes = Math.max(0, session.client.unconfirmedBytes - bytes);
      this._updateFlow(session);
    }
  }

  writeInput(id, socket, data) {
    const session = this._getReadySessionForSocket(id, socket);
    if (!session || typeof data !== 'string') {
      return false;
    }
    session.ptyProcess.write(data);
    return true;
  }

  writeBinary(id, socket, data) {
    const session = this._getReadySessionForSocket(id, socket);
    if (!session || !Buffer.isBuffer(data)) {
      return false;
    }
    session.ptyProcess.write(data);
    return true;
  }

  // Only the program that asked is told, so that the shell never receives a report as typed text.
  setTheme(id, socket, theme) {
    const session = this._getReadySessionForSocket(id, socket);
    if (!session) {
      return;
    }
    session.theme = theme;
    const reports = session.themeReports;
    if (reports
      && reports.theme !== theme
      && this.readForeground(session.ptyProcess.pid)?.group === reports.group) {
      reports.theme = theme;
      session.ptyProcess.write(`\x1b[?997;${theme === 'light' ? 2 : 1}n`);
    }
  }

  resize(id, socket, cols, rows) {
    const session = this._getReadySessionForSocket(id, socket);
    if (!session || !isValidTerminalSize(cols, rows)) {
      return false;
    }

    return this._enqueue(session, async () => {
      if (this._getReadySessionForSocket(id, socket) !== session) {
        return false;
      }
      session.terminal.resize(cols, rows);
      session.ptyProcess.resize(cols, rows);
      return true;
    });
  }

  async deleteSession(id) {
    const session = this.sessions.get(id);
    if (!session) {
      return false;
    }

    session.deleting = true;
    this.sessions.delete(id);
    if (session.client) {
      this._sendJson(session, session.client, {
        type: 'exit',
        exitCode: null,
        signal: 'SIGHUP',
      });
      this._closeClient(
        session,
        session.client,
        SOCKET_CLOSE_CODES.SESSION_ENDED,
        'Terminal session deleted.',
      );
    }

    this._signalSession(session.ptyProcess.pid, 'SIGHUP');
    try {
      session.ptyProcess.kill('SIGHUP');
    } catch (err) {
      if (err.code !== 'ESRCH') {
        this.logger.warn(`Unable to signal terminal session ${id}: ${err.message}`);
      }
    }

    await Promise.race([session.exitPromise, delay(this.killTimeoutMs)]);
    if (!session.exited) {
      this._signalSession(session.ptyProcess.pid, 'SIGKILL');
      try {
        session.ptyProcess.kill('SIGKILL');
      } catch (err) {
        if (err.code !== 'ESRCH') {
          this.logger.warn(`Unable to kill terminal session ${id}: ${err.message}`);
        }
      }
      await Promise.race([session.exitPromise, delay(250)]);
    }

    if (!session.exited) {
      session.exited = true;
      session.resolveExit({ exitCode: null, signal: 'SIGKILL' });
    }
    await session.queue;
    this._disposeSession(session);
    return true;
  }

  async shutdown() {
    await Promise.all([...this.sessions.keys()].map((id) => this.deleteSession(id)));
    await Promise.all(this.previewRemovals);
    if (this.previewRoot) {
      await this._removePreviews(this.previewRoot);
      this.previewRoot = null;
    }
  }

  // The root is in the temporary folder and belongs to this process alone, so that another instance
  // with the same home never clears the previews of running sessions.
  _createPreviewDirectory(id) {
    this.previewRoot ??= fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'previews-'));
    const directory = path.join(this.previewRoot, id);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    return directory;
  }

  _removePreviews(directory) {
    const removal = fs.promises.rm(directory, { recursive: true, force: true })
      .catch((err) => this.logger.warn(`Unable to remove previews: ${err.message}`))
      .finally(() => this.previewRemovals.delete(removal));
    this.previewRemovals.add(removal);
    return removal;
  }

  _getReadySessionForSocket(id, socket) {
    const session = this.sessions.get(id);
    if (!session || !session.client || !session.client.ready) {
      return null;
    }
    return session.client.socket === socket ? session : null;
  }

  _enqueue(session, task) {
    const operation = session.queue.then(task);
    session.queue = operation.catch((err) => {
      this.logger.error(`Terminal session ${session.id} queue error: ${err.message}`);
    });
    return operation;
  }

  _handleExit(session, event) {
    if (session.exited) {
      return;
    }
    session.exited = true;
    if (this.sessions.get(session.id) === session) {
      this.sessions.delete(session.id);
    }

    this._enqueue(session, async () => {
      if (session.client) {
        this._sendJson(session, session.client, {
          type: 'exit',
          exitCode: event.exitCode,
          signal: event.signal ?? null,
        });
        this._closeClient(
          session,
          session.client,
          SOCKET_CLOSE_CODES.SESSION_ENDED,
          'Terminal process exited.',
        );
      }
    }).finally(() => this._disposeSession(session));

    session.resolveExit(event);
  }

  _signalSession(sessionId, signal) {
    signalLinuxSession(sessionId, signal, {
      listSessionPids: this.listSessionPids,
      signalProcess: this.signalProcess,
      logger: this.logger,
    });
  }

  _displayPath(directory) {
    const home = this.terminalEnvironment.HOME;
    if (!home || home === '/') {
      return directory;
    }
    if (directory === home) {
      return '~';
    }
    return directory.startsWith(`${home}/`) ? `~${directory.slice(home.length)}` : directory;
  }

  _sendJson(session, client, message) {
    return this._send(session, client, JSON.stringify(message), false);
  }

  _sendBinary(session, client, data) {
    return this._send(session, client, data, true);
  }

  _send(session, client, data, binary) {
    const socket = client.socket;
    if (session.client !== client || socket.readyState !== 1) {
      return false;
    }

    socket.send(data, { binary });
    if (binary) {
      client.unconfirmedBytes += data.length;
    }
    return true;
  }

  _closeClient(session, client, code, reason) {
    if (session.client === client) {
      session.client = null;
    }
    client.ready = false;
    if (client.socket.readyState === 0 || client.socket.readyState === 1) {
      client.socket.close(code, reason);
    }
    this._updateFlow(session);
  }

  _updateFlow(session) {
    if (session.exited) {
      return;
    }
    const buffered = session.pendingOutput.length + (session.client?.unconfirmedBytes ?? 0);
    if (!session.paused && buffered > PAUSE_OUTPUT_BYTES) {
      session.paused = true;
      session.ptyProcess.pause();
    } else if (session.paused && buffered < RESUME_OUTPUT_BYTES) {
      session.paused = false;
      session.ptyProcess.resume();
    }
  }

  _disposeSession(session) {
    if (session.disposed) {
      return;
    }
    session.disposed = true;
    for (const disposable of session.disposables) {
      disposable.dispose();
    }
    session.terminal.dispose();
    this._removePreviews(session.previewDirectory);
  }
}

module.exports = {
  PAUSE_OUTPUT_BYTES,
  SOCKET_CLOSE_CODES,
  TerminalSessionManager,
  cleanTerminalTitle,
  isValidTerminalSize,
  delay,
  listLinuxSessionPids,
  readLinuxForeground,
  signalLinuxSession,
  writeTerminal,
};
