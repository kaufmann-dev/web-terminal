'use strict';

const fs = require('fs');

if (fs.existsSync('.env')) {
  process.loadEnvFile('.env');
}

const { MAX_VOICE_BYTES, MAX_VOICE_DURATION_MS, VoiceError, createTranscriptionService,
  recordingType } = require('./voice-transcription');
const http = require('http');
const path = require('path');
const { pipeline } = require('stream');
const { WorkspaceFileStore, UploadError, uploadError, DEFAULT_UPLOAD_LIMIT_MIB,
  UPLOAD_CHUNK_BYTES } = require('./workspace-file-store');
const { renderPreviewPage } = require('./file-preview');
const { CONTROL_ICONS, ICON_SPRITE } = require('./icons');
const { MARKDOWN_CSP, readMarkdownPreview } = require('./markdown-preview');
const { JSONL_CSP, MAX_JSONL_BYTES, readJsonlPreview } = require('./jsonl-preview');
const { filePreviewType } = require('./public/js/workspace-file-urls.mjs');
const { JobError, ScheduledJobManager } = require('./scheduled-job-manager');
const { renderErrorPage } = require('./error-page');
const express = require('express');
const session = require('express-session');
const MemoryStore = require('memorystore')(session);
const cookieParser = require('cookie-parser');
const { doubleCsrf } = require('csrf-csrf');
const helmet = require('helmet');
const compression = require('compression');
const { WebSocketServer } = require('ws');
const {
  IMAGE_TYPES,
  MAX_CLIPBOARD_IMAGE_BYTES,
  ClipboardImageStore,
  ClipboardImageValidationError,
} = require('./clipboard-image-store');
const {
  SOCKET_CLOSE_CODES,
  TerminalSessionManager,
  isValidTerminalSize,
} = require('./terminal-session-manager');

const TERMINAL_SESSION_ID_PATTERN = /^[0-9a-f]{8}$/;
const MAX_WEBSOCKET_PAYLOAD = 1024 * 1024;
const ATTACH_TIMEOUT_MS = 5000;
const HEARTBEAT_INTERVAL_MS = 30000;
const SHUTDOWN_GRACE_MS = 1000;
const OIDC_TRANSACTION_TTL_MS = 10 * 60 * 1000;
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WEBSOCKET_ACTIVITY_DEBOUNCE_MS = 15000;

function isValidTerminalSessionId(id) {
  return typeof id === 'string' && TERMINAL_SESSION_ID_PATTERN.test(id);
}

// The worker that reads PDFs loads its code, fonts, and character maps from this app, and nothing else.
const PDF_WORKER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";

// A workspace page runs its own scripts in an opaque origin, without this app's cookies, network access,
// or a way to open or steer other pages. `allow-forms` only lets its submit handlers run.
const HTML_CSP = [
  'sandbox allow-scripts allow-forms',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

// `csp` applies to the pages this app renders. A preview without `read` serves the file itself.
const PREVIEWS = new Map([
  ['markdown', {
    csp: MARKDOWN_CSP,
    read: readMarkdownPreview,
    layout: { mainClass: 'markdown-prose', stylesheets: ['/vendor/katex/katex.min.css'] },
    wrongType: 'Choose a .md or .markdown file to preview.',
    unavailable: 'The Markdown preview could not be opened.',
  }],
  ['jsonl', {
    csp: JSONL_CSP, read: readJsonlPreview,
    layout: { bodyClass: 'preview-wide', mainClass: 'jsonl-page', titleTag: 'h1' },
    wrongType: 'Choose a .jsonl file to preview.',
    unavailable: 'The table could not be opened.',
  }],
  ['html', {
    csp: MARKDOWN_CSP,
    layout: { mainClass: 'markdown-prose' },
    wrongType: 'Choose an .html or .htm file to preview.',
    unavailable: 'The page could not be opened.',
  }],
]);

const THEMES = ['dark', 'light'];
const THEME_COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

function themeOf(req) {
  return req.cookies?.theme === 'light' ? 'light' : 'dark';
}

// Pages carry their theme in the markup: the Markdown reader runs no script, and no page may flash the
// other theme first.
function readThemedView(name, icons = '') {
  const html = fs.readFileSync(path.join(__dirname, 'views', name), 'utf8')
    .replace('<!-- icons -->', () => icons);
  return new Map(THEMES.map((theme) => [theme, html.replace('data-theme="dark">', `data-theme="${theme}">`)]));
}

function sendThemedPage(res, html) {
  if (!res.get('Cache-Control')) res.set('Cache-Control', 'no-cache');
  return res.type('html').send(html);
}

const FILE_UNAVAILABLE = 'This file is unavailable. It may have been moved or deleted.';
const FILE_CONTENT_ROUTE = '/api/files/content/*path';

function requestedPreview(query) {
  return query.download === '1' ? undefined : PREVIEWS.get(query.view);
}

function sendPreview(res, filePath, preview, page) {
  return res.status(page.status ?? 200).set({
    'Content-Security-Policy': preview.csp,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  }).type('html').send(renderPreviewPage(filePath, {
    theme: themeOf(res.req),
    framed: res.req.get('sec-fetch-dest') === 'iframe',
    ...preview.layout,
    ...page,
  }));
}

const SERVER_ONLY_ENVIRONMENT = [
  'NODE_ENV',
  'PORT',
  'HOST',
  'PUBLIC_ORIGIN',
  'TRUST_PROXY',
  'UPLOAD_LIMIT_MIB',
  'SOURCE_COMMIT',
  'COOLIFY_BRANCH',
  'COOLIFY_CONTAINER_NAME',
  'COOLIFY_FQDN',
  'COOLIFY_RESOURCE_UUID',
  'COOLIFY_URL',
];

function createTerminalEnvironment({
  terminalHome,
  terminalWorkdir,
  fontconfigFile = process.env.FONTCONFIG_FILE,
  fontconfigPath = process.env.FONTCONFIG_PATH,
}) {
  const terminalEnvironment = {
    ...process.env,
    HOME: terminalHome,
    LANG: 'C.UTF-8',
    LC_CTYPE: 'C.UTF-8',
    XDG_CONFIG_HOME: path.join(terminalHome, '.config'),
    XDG_DATA_HOME: path.join(terminalHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(terminalHome, '.cache'),
    PATH: [
      path.join(terminalHome, '.local', 'bin'),
      path.join(__dirname, 'node_modules', '.bin'),
      '/usr/local/bin',
      process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      path.join(terminalHome, '.linuxbrew', 'bin'),
      path.join(terminalHome, '.linuxbrew', 'sbin'),
    ].join(path.delimiter),
    NPM_CONFIG_PREFIX: path.join(terminalHome, '.local'),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    EDITOR: process.env.EDITOR || 'micro',
    VISUAL: process.env.VISUAL || 'micro',
    AGENT_BROWSER_CONTENT_BOUNDARIES: '1',
    TERMINAL_WORKDIR: terminalWorkdir,
    TERMINAL_HOME: terminalHome,
  };

  if (fontconfigFile) {
    terminalEnvironment.FONTCONFIG_FILE = fontconfigFile;
  } else {
    delete terminalEnvironment.FONTCONFIG_FILE;
  }
  if (fontconfigPath) {
    terminalEnvironment.FONTCONFIG_PATH = fontconfigPath;
  } else {
    delete terminalEnvironment.FONTCONFIG_PATH;
  }

  for (const name of Object.keys(terminalEnvironment)) {
    if (name.startsWith('OIDC_')) {
      delete terminalEnvironment[name];
    }
  }
  delete terminalEnvironment.SESSION_SECRET;
  delete terminalEnvironment.ELEVENLABS_API_KEY;
  delete terminalEnvironment.LC_ALL;
  // Belongs to the session this server was started in, if any.
  delete terminalEnvironment.WEB_TERMINAL_PREVIEWS;
  // Server and deployment settings would otherwise change the behavior of projects run in the terminal.
  for (const name of SERVER_ONLY_ENVIRONMENT) {
    delete terminalEnvironment[name];
  }
  return terminalEnvironment;
}

function normalizeIssuerUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username
      || url.password
      || url.search
      || url.hash) {
      return null;
    }
    return url.href;
  } catch (err) {
    return null;
  }
}

function getApplicationSessionDeadline(authSession) {
  if (!authSession || !Number.isFinite(authSession.loginAt)
    || !Number.isFinite(authSession.lastActivityAt)) {
    return null;
  }
  return Math.min(
    authSession.lastActivityAt + SESSION_IDLE_TTL_MS,
    authSession.loginAt + SESSION_ABSOLUTE_TTL_MS,
  );
}

function isApplicationSessionActive(authSession, now) {
  const deadline = getApplicationSessionDeadline(authSession);
  return Boolean(authSession && authSession.authenticated && deadline !== null && now < deadline);
}

function applyApplicationSessionDeadline(authSession) {
  const deadline = getApplicationSessionDeadline(authSession);
  if (deadline === null || !authSession.cookie) {
    return null;
  }
  authSession.cookie.expires = new Date(deadline);
  return deadline;
}

function saveRequestSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

function regenerateRequestSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function normalizePublicOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash) {
      return null;
    }
    return url.origin;
  } catch (err) {
    return null;
  }
}

function hasExactSameOrigin(req, publicOrigin) {
  const origin = req.headers.origin;
  return typeof origin === 'string' && origin === publicOrigin;
}

function rejectUpgrade(socket, statusCode, message) {
  const statusText = http.STATUS_CODES[statusCode] || 'Error';
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n`
    + 'Connection: close\r\n'
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + '\r\n'
    + body,
  );
}

// RFC 5987 encoding for Content-Disposition filename* values.
// The browser may have left while the source was opened. `pipeline` then throws and leaves the source open, and
// Node ends the whole process when it later collects an open file.
function sendStream(source, res, done = () => {}) {
  if (res.destroyed) {
    source.destroy();
    done();
    return;
  }
  pipeline(source, res, done);
}

function encodeFilename(name) {
  return encodeURIComponent(name)
    .replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function isStrictBase64(value) {
  return value.length % 4 === 0
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
}

function createWebTerminal(options = {}) {
  const configuredPublicOrigin = options.publicOrigin ?? process.env.PUBLIC_ORIGIN;
  const configuredIssuerUrl = options.oidcIssuerUrl ?? process.env.OIDC_ISSUER_URL;
  const config = {
    oidcIssuerUrl: normalizeIssuerUrl(configuredIssuerUrl),
    oidcClientId: options.oidcClientId ?? process.env.OIDC_CLIENT_ID,
    oidcClientSecret: options.oidcClientSecret ?? process.env.OIDC_CLIENT_SECRET,
    sessionSecret: options.sessionSecret ?? process.env.SESSION_SECRET,
    publicOrigin: normalizePublicOrigin(configuredPublicOrigin),
    terminalWorkdir: options.terminalWorkdir ?? process.env.TERMINAL_WORKDIR ?? '/code',
    terminalHome: options.terminalHome
      ?? process.env.TERMINAL_HOME
      ?? process.env.TERMINAL_WORKDIR
      ?? '/code',
    nodeEnv: options.nodeEnv ?? process.env.NODE_ENV ?? 'production',
    port: options.port ?? Number(process.env.PORT || 3000),
    uploadLimitMib: String(options.uploadLimitMib ?? (process.env.UPLOAD_LIMIT_MIB || DEFAULT_UPLOAD_LIMIT_MIB)),
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
    websocketActivityDebounceMs:
      options.websocketActivityDebounceMs ?? WEBSOCKET_ACTIVITY_DEBOUNCE_MS,
    clipboardImageDirectory: options.clipboardImageDirectory
      ?? path.join(
        options.terminalHome
          ?? process.env.TERMINAL_HOME
          ?? process.env.TERMINAL_WORKDIR
          ?? '/code',
        '.cache',
        'web-terminal',
        'clipboard-images',
      ),
  };
  config.jobStateDirectory = options.jobStateDirectory
    ?? path.join(config.terminalHome, '.local', 'state', 'web-terminal', 'jobs');

  if (!configuredIssuerUrl || !config.oidcClientId || !config.oidcClientSecret
    || !config.sessionSecret || !configuredPublicOrigin) {
    throw new Error(
      'Missing required environment variables: OIDC_ISSUER_URL, OIDC_CLIENT_ID, '
      + 'OIDC_CLIENT_SECRET, SESSION_SECRET, PUBLIC_ORIGIN',
    );
  }
  if (!config.oidcIssuerUrl) {
    throw new Error('OIDC_ISSUER_URL must be an HTTP(S) URL without credentials, query, or fragment.');
  }
  if (!config.publicOrigin) {
    throw new Error('PUBLIC_ORIGIN must be an HTTP(S) origin without a path, query, or fragment.');
  }
  if (!path.isAbsolute(config.terminalWorkdir) || !path.isAbsolute(config.terminalHome)) {
    throw new Error('TERMINAL_WORKDIR and TERMINAL_HOME must be absolute paths.');
  }
  const uploadMaxBytes = Number(config.uploadLimitMib) * 1024 * 1024;
  if (!/^[1-9]\d*$/.test(config.uploadLimitMib) || !Number.isSafeInteger(uploadMaxBytes)) {
    throw new Error('UPLOAD_LIMIT_MIB must be a positive whole number of MiB.');
  }

  const terminalEnvironment = createTerminalEnvironment(config);
  const workspaceFileStore = new WorkspaceFileStore({
    directory: config.terminalWorkdir,
    home: config.terminalHome,
    maxBytes: uploadMaxBytes,
  });
  const clipboardImageStore = options.clipboardImageStore || new ClipboardImageStore({
    directory: config.clipboardImageDirectory,
  });
  const sessionManager = options.sessionManager || new TerminalSessionManager({
    terminalEnvironment,
    terminalWorkdir: config.terminalWorkdir,
    bashRcPath: path.join(__dirname, 'scripts', 'terminal.bashrc'),
  });
  const jobManager = options.jobManager || new ScheduledJobManager({
    stateDirectory: config.jobStateDirectory,
    terminalEnvironment,
    terminalWorkdir: config.terminalWorkdir,
  });
  const now = options.now || Date.now;
  const suppliedOpenidClient = options.openidClient;
  let openidClient;
  let oidcConfiguration;

  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"],
        imgSrc: ["'self'"],
        fontSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(compression());

  const sessionStore = new MemoryStore({
    checkPeriod: 60 * 60 * 1000,
    max: 1000,
    ttl: (_storeOptions, storedSession) => {
      const applicationDeadline = getApplicationSessionDeadline(storedSession);
      const transactionDeadline = storedSession?.oidcTransaction
        ? storedSession.oidcTransaction.createdAt + OIDC_TRANSACTION_TTL_MS
        : null;
      const deadline = applicationDeadline ?? transactionDeadline;
      return Number.isFinite(deadline) ? Math.max(1, deadline - now()) : 1;
    },
  });
  // Passive requests must not move the store deadline. Interactive activity
  // explicitly saves the session with its recalculated cookie expiry.
  sessionStore.touch = undefined;
  const sessionMiddleware = session({
    name: 'terminal.sid',
    secret: config.sessionSecret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: config.nodeEnv === 'production',
      sameSite: 'Lax',
    },
  });
  app.use(sessionMiddleware);
  app.use(cookieParser());

  const {
    doubleCsrfProtection,
    generateCsrfToken,
    invalidCsrfTokenError,
  } = doubleCsrf({
    getSecret: () => config.sessionSecret,
    getSessionIdentifier: (req) => req.session.id,
    cookieName: 'terminal.csrf',
    cookieOptions: {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.nodeEnv === 'production',
      path: '/',
    },
    getCsrfTokenFromRequest: (req) => req.headers['csrf-token'],
  });

  const loginSockets = new Map();
  const voiceRequests = new Map();
  const uploadRequests = new Map();
  const uploadTasks = new Set();
  const archiveRequests = new Set();
  const transcription = options.transcription || createTranscriptionService({
    apiKey: options.elevenlabsApiKey ?? process.env.ELEVENLABS_API_KEY,
  });

  function trackLoginSocket(loginSessionId, socket) {
    let sockets = loginSockets.get(loginSessionId);
    if (!sockets) {
      sockets = new Set();
      loginSockets.set(loginSessionId, sockets);
    }
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      if (sockets.size === 0) {
        loginSockets.delete(loginSessionId);
      }
    });
  }

  function closeLoginSockets(loginSessionId, code, reason) {
    voiceRequests.get(loginSessionId)?.abort();
    uploadRequests.get(loginSessionId)?.abort.abort();
    const sockets = loginSockets.get(loginSessionId);
    if (!sockets) {
      return;
    }
    for (const socket of sockets) {
      if (socket.readyState === 0 || socket.readyState === 1) {
        socket.skipActivityFlush = true;
        socket.close(code, reason);
      }
    }
  }

  function destroyRequestLogin(req, callback = () => {}) {
    const loginSessionId = req.sessionID;
    closeLoginSockets(loginSessionId, SOCKET_CLOSE_CODES.AUTH_EXPIRED, 'Authentication expired.');
    req.session.destroy((err) => callback(err));
  }

  function recordHttpActivity(req) {
    const activityAt = now();
    if (!isApplicationSessionActive(req.session, activityAt)) {
      return false;
    }
    req.session.lastActivityAt = activityAt;
    applyApplicationSessionDeadline(req.session);
    return true;
  }

  app.use((req, res, next) => {
    if (req.session) {
      req.session.touch = () => req.session;
    }
    if (!req.session || !req.session.authenticated
      || isApplicationSessionActive(req.session, now())) {
      next();
      return;
    }
    destroyRequestLogin(req, (err) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  });

  app.use('/static', express.static(path.join(__dirname, 'public')));

  function requireAuth(req, res, next) {
    if (req.session && req.session.authenticated) {
      return next();
    }
    return res.redirect('/');
  }

  function requireApiAuth(req, res, next) {
    if (req.session && req.session.authenticated) {
      return next();
    }
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const xtermEntry = require.resolve('@xterm/xterm');
  const fitEntry = require.resolve('@xterm/addon-fit');
  const webLinksEntry = require.resolve('@xterm/addon-web-links');
  const interEntry = require.resolve('@fontsource/inter');
  const jetBrainsMonoEntry = require.resolve('@fontsource/jetbrains-mono');
  const xtermModule = path.join(path.dirname(xtermEntry), 'xterm.mjs');
  const fitModule = path.join(path.dirname(fitEntry), 'addon-fit.mjs');
  const webLinksModule = path.join(path.dirname(webLinksEntry), 'addon-web-links.mjs');
  const xtermStylesheet = path.join(path.dirname(path.dirname(xtermEntry)), 'css', 'xterm.css');
  const katexStylesheet = require.resolve('katex/dist/katex.min.css');
  const katexFontDirectory = path.join(path.dirname(katexStylesheet), 'fonts');
  const katexFonts = fs.readdirSync(katexFontDirectory).filter((fileName) => fileName.endsWith('.woff2'));
  const fontFiles = new Map([
    ['inter-400.woff2', path.join(path.dirname(interEntry), 'files', 'inter-latin-400-normal.woff2')],
    ['inter-500.woff2', path.join(path.dirname(interEntry), 'files', 'inter-latin-500-normal.woff2')],
    ['inter-600.woff2', path.join(path.dirname(interEntry), 'files', 'inter-latin-600-normal.woff2')],
    [
      'jetbrains-mono-400.woff2',
      path.join(path.dirname(jetBrainsMonoEntry), 'files', 'jetbrains-mono-latin-400-normal.woff2'),
    ],
    [
      'jetbrains-mono-600.woff2',
      path.join(path.dirname(jetBrainsMonoEntry), 'files', 'jetbrains-mono-latin-600-normal.woff2'),
    ],
  ]);

  for (const [fileName, filePath] of fontFiles) {
    app.get(`/vendor/fonts/${fileName}`, (req, res) => {
      res.type('font/woff2').sendFile(filePath);
    });
  }

  for (const [name, svg] of CONTROL_ICONS) {
    app.get(`/vendor/icons/${name}.svg`, requireAuth, (req, res) => res.type('svg').send(svg));
  }

  app.get('/vendor/xterm/xterm.mjs', requireAuth, (req, res) => res.sendFile(xtermModule));
  app.get('/vendor/xterm/addon-fit.mjs', requireAuth, (req, res) => res.sendFile(fitModule));
  app.get('/vendor/xterm/addon-web-links.mjs', requireAuth, (req, res) => res.sendFile(webLinksModule));
  app.get('/vendor/xterm/xterm.css', requireAuth, (req, res) => res.sendFile(xtermStylesheet));
  app.get('/vendor/katex/katex.min.css', requireAuth, (req, res) => res.sendFile(katexStylesheet));
  for (const fileName of katexFonts) {
    app.get(`/vendor/katex/fonts/${fileName}`, requireAuth, (req, res) => {
      res.type('font/woff2').sendFile(path.join(katexFontDirectory, fileName));
    });
  }

  // The legacy build also runs in browsers that are a few years old.
  const pdfjsDirectory = path.dirname(require.resolve('pdfjs-dist/package.json'));
  for (const [name, source] of [
    ['pdf.mjs', 'legacy/build/pdf.min.mjs'],
    ['pdf_viewer.mjs', 'legacy/web/pdf_viewer.mjs'],
    ['pdf_viewer.css', 'legacy/web/pdf_viewer.css'],
  ]) {
    app.get(`/vendor/pdfjs/${name}`, requireAuth, (req, res) => res.sendFile(path.join(pdfjsDirectory, source)));
  }
  // PDFs are parsed here. A worker follows the policy of its own file, so only it may run the WebAssembly image decoders.
  app.get('/vendor/pdfjs/pdf.worker.mjs', requireAuth, (req, res) => {
    res.set('Content-Security-Policy', PDF_WORKER_CSP);
    res.sendFile(path.join(pdfjsDirectory, 'legacy/build/pdf.worker.min.mjs'));
  });
  for (const [name, source] of [
    ['cmaps', 'cmaps'], ['iccs', 'iccs'], ['images', 'legacy/web/images'], ['standard_fonts', 'standard_fonts'], ['wasm', 'wasm'],
  ]) {
    app.use(`/vendor/pdfjs/${name}`, requireAuth, express.static(path.join(pdfjsDirectory, source), { index: false, redirect: false }));
  }

  app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  const loginPages = readThemedView('login.html');
  app.get('/', (req, res) => {
    if (req.session && req.session.authenticated) {
      return res.redirect('/terminal');
    }
    return sendThemedPage(res, loginPages.get(themeOf(req)));
  });

  function sendSignInError(req, res, status, message) {
    return sendThemedPage(res.status(status), renderErrorPage(status, themeOf(req), {
      title: 'Sign-in failed',
      message,
      action: { label: 'Sign in again', href: '/login' },
    }));
  }

  app.get('/login', async (req, res) => {
    if (req.session && req.session.authenticated) {
      return res.redirect('/terminal');
    }
    try {
      const codeVerifier = openidClient.randomPKCECodeVerifier();
      const codeChallenge = await openidClient.calculatePKCECodeChallenge(codeVerifier);
      const transaction = {
        codeVerifier,
        state: openidClient.randomState(),
        nonce: openidClient.randomNonce(),
        createdAt: now(),
      };
      req.session.oidcTransaction = transaction;
      req.session.cookie.expires = new Date(transaction.createdAt + OIDC_TRANSACTION_TTL_MS);
      await saveRequestSession(req);
      const authorizationUrl = openidClient.buildAuthorizationUrl(oidcConfiguration, {
        redirect_uri: `${config.publicOrigin}/auth/callback`,
        scope: 'openid',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state: transaction.state,
        nonce: transaction.nonce,
      });
      return res.redirect(authorizationUrl.href);
    } catch (err) {
      console.error('OIDC authorization initialization error:', err.message);
      return sendSignInError(req, res, 503, 'Sign-in could not be started. Try again in a moment.');
    }
  });

  app.get('/auth/callback', async (req, res) => {
    const transaction = req.session && req.session.oidcTransaction;
    if (!transaction || typeof transaction !== 'object'
      || !Number.isFinite(transaction.createdAt)
      || now() - transaction.createdAt >= OIDC_TRANSACTION_TTL_MS
      || now() < transaction.createdAt) {
      if (transaction) {
        await new Promise((resolve) => req.session.destroy(() => resolve()));
      }
      return sendSignInError(req, res, 400, 'This sign-in took too long or was already used.');
    }

    delete req.session.oidcTransaction;
    try {
      await saveRequestSession(req);
    } catch (err) {
      console.error('OIDC transaction invalidation error:', err.message);
      return sendSignInError(req, res, 500, 'Sign-in could not be completed. Try again in a moment.');
    }

    let tokens;
    try {
      const callbackUrl = new URL(req.originalUrl, config.publicOrigin);
      tokens = await openidClient.authorizationCodeGrant(oidcConfiguration, callbackUrl, {
        pkceCodeVerifier: transaction.codeVerifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
      });
    } catch (err) {
      console.error('OIDC callback validation error:', err.message);
      return err.error === 'access_denied'
        ? sendSignInError(req, res, 403, 'Your identity provider did not allow this account to sign in.')
        : sendSignInError(req, res, 400, 'The response from your identity provider was not valid.');
    }

    const claims = tokens.claims();
    const metadata = oidcConfiguration.serverMetadata();
    if (!claims || typeof tokens.id_token !== 'string') {
      return sendSignInError(req, res, 400, 'The response from your identity provider was not valid.');
    }
    if (claims.iss !== metadata.issuer) {
      await new Promise((resolve) => req.session.destroy(() => resolve()));
      return sendSignInError(req, res, 400, 'The response from your identity provider was not valid.');
    }

    try {
      await regenerateRequestSession(req);
      req.session.touch = () => req.session;
      const loginAt = now();
      req.session.authenticated = true;
      req.session.loginAt = loginAt;
      req.session.lastActivityAt = loginAt;
      req.session.idToken = tokens.id_token;
      applyApplicationSessionDeadline(req.session);
      await saveRequestSession(req);
      return res.redirect('/terminal');
    } catch (err) {
      console.error('Application session creation error:', err.message);
      return sendSignInError(req, res, 500, 'Sign-in could not be completed. Try again in a moment.');
    }
  });

  app.get('/csrf-token', requireApiAuth, (req, res) => {
    // A persistent cookie survives iOS dropping session-only cookies while
    // the page is suspended in the background.
    const expires = new Date(req.session.loginAt + SESSION_ABSOLUTE_TTL_MS);
    res.json({ csrfToken: generateCsrfToken(req, res, { cookieOptions: { expires } }) });
  });

  app.get('/api/voice', requireApiAuth, (req, res) => {
    res.set('Cache-Control', 'no-store').json({
      available: transcription.available,
      maxBytes: MAX_VOICE_BYTES,
      maxDurationMs: MAX_VOICE_DURATION_MS,
    });
  });

  app.post('/api/voice/transcriptions', requireApiAuth, doubleCsrfProtection,
    (req, res, next) => {
      if (!transcription.available) {
        return res.status(503).json({ error: 'Dictation is not set up.' });
      }
      req.voiceType = recordingType(req.get('content-type'));
      if (!req.voiceType || req.get('content-encoding')) {
        return res.status(415).json({ error: 'Send WebM, MP4, or Ogg audio.' });
      }
      if (voiceRequests.has(req.sessionID)) {
        return res.status(429).json({ error: 'A transcription is already in progress.' });
      }
      const abort = new AbortController();
      voiceRequests.set(req.sessionID, abort);
      req.voiceAbort = abort;
      const release = () => {
        abort.abort();
        if (voiceRequests.get(req.sessionID) === abort) voiceRequests.delete(req.sessionID);
      };
      req.once('aborted', release);
      res.once('close', release);
      res.once('finish', release);
      next();
    },
    express.raw({ type: () => true, limit: MAX_VOICE_BYTES, inflate: false }),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        if (!Buffer.isBuffer(req.body) || !req.body.length) {
          return res.status(400).json({ error: 'Record some audio first.' });
        }
        if (!recordHttpActivity(req)) {
          return res.status(401).json({ error: 'Authentication required.' });
        }
        // Persist the submission timestamp now, before the transcription.
        await saveRequestSession(req);
        req.voiceAbort.signal.throwIfAborted();
        const audio = req.body;
        req.body = undefined;
        const text = await transcription.transcribe({ audio, type: req.voiceType, signal: req.voiceAbort.signal });
        if (!req.voiceAbort.signal.aborted) res.json({ text });
      } catch (err) {
        if (!req.voiceAbort.signal.aborted) {
          res.status(err instanceof VoiceError ? err.status : 502).json({
            error: err instanceof VoiceError ? err.message : 'Voice transcription failed. Record again.',
          });
        } else if (!res.destroyed) {
          res.status(409).json({ error: 'Transcription canceled.' });
        }
      } finally {
        req.body = undefined;
      }
    });

  app.get('/api/files', requireApiAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { path: requestedPath, session: sessionId } = req.query;
    try {
      if (requestedPath === undefined && sessionId !== undefined) {
        if (!isValidTerminalSessionId(sessionId)) {
          throw new UploadError(400, 'Invalid terminal session ID.');
        }
        const directory = sessionManager.getSessionDirectory(sessionId);
        if (directory) {
          try {
            return res.json(await workspaceFileStore.list(directory));
          } catch (error) {
            const { status } = uploadError(error);
            if (status !== 400 && status !== 403) throw error;
          }
        }
      }
      return res.json(await workspaceFileStore.list(requestedPath));
    } catch (error) {
      const failure = uploadError(error);
      return res.status(failure.status).json({ error: failure.message });
    }
  });

  // The absolute path is part of the URL so browser tabs and viewers show the filename.
  app.get(FILE_CONTENT_ROUTE, (req, res, next) => {
    if (requestedPreview(req.query)) {
      res.set('Cache-Control', 'no-store');
      return requireAuth(req, res, next);
    }
    return requireApiAuth(req, res, next);
  }, async (req, res) => {
    const filePath = `/${req.params.path.join('/')}`;
    const preview = requestedPreview(req.query);
    res.set('Cache-Control', 'no-store');
    if (preview && filePreviewType(filePath) !== req.query.view) {
      return sendPreview(res, filePath, preview, { status: 415, message: preview.wrongType });
    }
    let file;
    try {
      file = await workspaceFileStore.openFile(filePath);
      if (preview?.read) return sendPreview(res, filePath, preview, await preview.read(file, filePath));
    } catch (error) {
      const failure = uploadError(error);
      if (preview) {
        const status = failure.status === 400 ? 404 : failure.status;
        const message = status === 404 ? FILE_UNAVAILABLE
          : status === 403 ? 'The server does not have permission to read this file.'
            : preview.unavailable;
        return sendPreview(res, filePath, preview, { status, message });
      }
      return res.status(failure.status).json({ error: failure.message });
    }
    if (preview) {
      if (!file.type) {
        await file.handle.close();
        return sendPreview(res, filePath, preview,
          { status: 415, message: 'This file is not valid UTF-8 HTML.', download: true });
      }
      file.type = 'text/html; charset=utf-8';
    }
    const inline = file.type && req.query.download !== '1';
    const filename = encodeFilename(file.name);
    res.set({
      // no-transform keeps compression from dropping Content-Length and download progress.
      'Cache-Control': 'no-store, no-transform',
      'Content-Type': inline ? file.type : 'application/octet-stream',
      'Content-Length': String(file.size),
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`,
      'X-Content-Type-Options': 'nosniff',
      'X-File-Version': file.version,
    });
    // Workspace files are untrusted: a sandboxed document has an opaque origin and cannot run
    // script. Chromium's PDF viewer does not load in a sandboxed document, and a PDF has no
    // access to this origin's DOM, so PDFs keep the application policy.
    // The file viewer frames the others, so their policies allow this origin as the parent.
    if (inline && file.type !== 'application/pdf') {
      res.set('Content-Security-Policy', preview ? HTML_CSP
        : "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'");
    }
    // Browsers seek in audio and video with single byte ranges.
    const ranges = req.range(file.size);
    let start = 0;
    let end = file.size - 1;
    if (ranges === -1) {
      await file.handle.close();
      return res.status(416).set({ 'Content-Range': `bytes */${file.size}`, 'Content-Length': '0' }).end();
    }
    if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
      ({ start, end } = ranges[0]);
      res.status(206).set({
        'Content-Range': `bytes ${start}-${end}/${file.size}`,
        'Content-Length': String(end - start + 1),
      });
    }
    if (!file.size) {
      await file.handle.close();
      return res.end();
    }
    return sendStream(file.handle.createReadStream({ start, end }), res);
  });

  // Saves an edited table over the version it was loaded from.
  app.put(FILE_CONTENT_ROUTE, requireApiAuth, doubleCsrfProtection,
    express.raw({ type: 'application/octet-stream', limit: MAX_JSONL_BYTES, inflate: false }),
    async (req, res) => {
      const filePath = `/${req.params.path.join('/')}`;
      res.set('Cache-Control', 'no-store');
      if (filePreviewType(filePath) !== 'jsonl' || !Buffer.isBuffer(req.body)) {
        return res.status(415).json({ error: 'Send a .jsonl file as application/octet-stream.' });
      }
      if (!recordHttpActivity(req)) {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      try {
        await saveRequestSession(req);
        const version = await workspaceFileStore.replaceFile(filePath, { version: req.query.version, data: req.body });
        return res.json({ version });
      } catch (error) {
        const failure = uploadError(error);
        const status = failure.status === 400 ? 404 : failure.status;
        const message = status === 404 ? FILE_UNAVAILABLE
          : status === 403 ? 'The server does not have permission to change this file.'
            : failure.message;
        return res.status(status).json({ error: message });
      }
    });

  // Folders download as streamed ZIP attachments; hidden entries are included only on request.
  app.get('/api/files/archive', requireApiAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const abort = new AbortController();
    let archive;
    try {
      archive = await workspaceFileStore.archive(req.query.path, {
        includeHidden: req.query.hidden === '1', signal: abort.signal });
    } catch (error) {
      const failure = uploadError(error);
      return res.status(failure.status).json({ error: failure.message });
    }
    archiveRequests.add(abort);
    res.set({
      'Cache-Control': 'no-store, no-transform',
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeFilename(`${archive.name}.zip`)}`,
      'X-Content-Type-Options': 'nosniff',
    });
    return sendStream(archive.stream, res, () => {
      abort.abort();
      archiveRequests.delete(abort);
    });
  });

  const uploadIdentity = (source = {}) => ({
    filename: source.filename, size: source.size, lastModified: source.lastModified,
  });
  const sendUploadError = (res, error) => {
    const failure = uploadError(error);
    if (res.destroyed) return;
    res.status(failure.status).json({
      error: failure.message,
      ...(Number.isInteger(failure.offset) ? { offset: failure.offset } : {}),
    });
  };
  // A newer upload request from the same login replaces an older one, which may belong to a stalled
  // connection the browser has already given up on.
  async function releaseUploadSlot(loginSessionId) {
    while (uploadRequests.has(loginSessionId)) {
      const previous = uploadRequests.get(loginSessionId);
      previous.abort.abort();
      await previous.task;
    }
  }

  app.get('/api/uploads', requireApiAuth, (req, res) => {
    res.set('Cache-Control', 'no-store').json({ maxBytes: uploadMaxBytes, chunkBytes: UPLOAD_CHUNK_BYTES });
  });

  app.post('/api/uploads', requireApiAuth, doubleCsrfProtection, express.json(), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      return res.json(await workspaceFileStore.begin(uploadIdentity(req.body), { directory: req.body?.directory }));
    } catch (error) {
      return sendUploadError(res, error);
    }
  });

  app.put('/api/uploads', requireApiAuth, doubleCsrfProtection, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.get('content-type') !== 'application/octet-stream' || req.get('content-encoding')) {
      return res.status(415).json({ error: 'Send an uncompressed file as application/octet-stream.' });
    }
    const loginSessionId = req.sessionID;
    await releaseUploadSlot(loginSessionId);
    const abort = new AbortController();
    let finish;
    const task = new Promise((resolve) => { finish = resolve; });
    uploadRequests.set(loginSessionId, { abort, task });
    uploadTasks.add(task);
    let deadlineTimer;
    try {
      const result = await workspaceFileStore.append(req, uploadIdentity(req.query), {
        directory: req.query.directory,
        offset: req.query.offset,
        signal: abort.signal,
        onAccepted: async () => {
          if (!recordHttpActivity(req)) throw new UploadError(401, 'Your login session has expired.');
          await saveRequestSession(req);
          deadlineTimer = setTimeout(() => abort.abort(new UploadError(401, 'Your login session has expired.')),
            Math.max(0, getApplicationSessionDeadline(req.session) - now()));
          deadlineTimer.unref();
        },
        beforePublish: async () => {
          await new Promise((resolve, reject) => req.session.reload((error) => (
            error ? reject(new UploadError(401, 'Your login session has expired.')) : resolve()
          )));
          if (!isApplicationSessionActive(req.session, now())) {
            throw new UploadError(401, 'Your login session has expired.');
          }
          abort.signal.throwIfAborted();
        },
      });
      return res.status(result.path ? 201 : 200).json(result);
    } catch (error) {
      return sendUploadError(res, error);
    } finally {
      clearTimeout(deadlineTimer);
      req.resume();
      if (uploadRequests.get(loginSessionId)?.task === task) uploadRequests.delete(loginSessionId);
      uploadTasks.delete(task);
      finish();
    }
  });

  app.delete('/api/uploads', requireApiAuth, doubleCsrfProtection, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await releaseUploadSlot(req.sessionID);
      await workspaceFileStore.discard(uploadIdentity(req.query), { directory: req.query.directory });
      return res.status(204).end();
    } catch (error) {
      return sendUploadError(res, error);
    }
  });

  // General body parsers follow the protected streaming and raw routes.
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());

  app.get('/api/terminal-sessions', requireApiAuth, (req, res) => {
    res.json({ sessions: sessionManager.listSessions() });
  });

  app.post('/api/terminal-sessions', requireApiAuth, doubleCsrfProtection, (req, res) => {
    const { currentSession } = req.body ?? {};
    if (currentSession !== undefined && !isValidTerminalSessionId(currentSession)) {
      return res.status(400).json({ error: 'Invalid terminal session ID.' });
    }
    try {
      const terminalSession = sessionManager.createSession(currentSession);
      recordHttpActivity(req);
      return res.status(201).json({ session: terminalSession });
    } catch (err) {
      console.error('Terminal session service error:', err.message);
      return res.status(503).json({ error: 'Terminal session service unavailable.' });
    }
  });

  app.post(
    '/api/clipboard-images',
    requireApiAuth,
    doubleCsrfProtection,
    express.raw({
      type: Object.keys(IMAGE_TYPES),
      limit: MAX_CLIPBOARD_IMAGE_BYTES,
    }),
    async (req, res) => {
      const contentType = (req.get('content-type') || '').split(';', 1)[0].toLowerCase();
      if (!IMAGE_TYPES[contentType]) {
        return res.status(415).json({ error: 'Use a PNG, JPEG, or WebP clipboard image.' });
      }
      try {
        const imagePath = await clipboardImageStore.save(req.body, contentType);
        recordHttpActivity(req);
        return res.status(201).json({ path: imagePath });
      } catch (err) {
        if (err instanceof ClipboardImageValidationError
          || err.code === 'INVALID_CLIPBOARD_IMAGE') {
          return res.status(415).json({ error: err.message });
        }
        console.error('Clipboard image storage error:', err.message);
        return res.status(503).json({ error: 'Clipboard image storage unavailable.' });
      }
    },
  );

  app.patch('/api/terminal-sessions/:id', requireApiAuth, doubleCsrfProtection, (req, res) => {
    const { name, position } = req.body ?? {};
    if (!isValidTerminalSessionId(req.params.id)
      || (name === undefined && position === undefined)
      || (name !== undefined && typeof name !== 'string')
      || (position !== undefined && !(Number.isInteger(position) && position >= 0))) {
      return res.status(400).json({ error: 'Invalid terminal session change.' });
    }
    if (!sessionManager.updateSession(req.params.id, { name, position })) {
      return res.status(404).json({ error: 'Terminal session not found.' });
    }
    recordHttpActivity(req);
    return res.json({ sessions: sessionManager.listSessions() });
  });

  app.delete(
    '/api/terminal-sessions/:id',
    requireApiAuth,
    doubleCsrfProtection,
    async (req, res) => {
      const { id } = req.params;
      if (!isValidTerminalSessionId(id)) {
        return res.status(400).json({ error: 'Invalid terminal session ID.' });
      }

      try {
        if (!(await sessionManager.deleteSession(id))) {
          return res.status(404).json({ error: 'Terminal session not found.' });
        }
        recordHttpActivity(req);
        return res.status(204).end();
      } catch (err) {
        console.error('Terminal session service error:', err.message);
        return res.status(503).json({ error: 'Terminal session service unavailable.' });
      }
    },
  );

  function sendJobError(res, err) {
    if (err instanceof JobError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Scheduled job service error:', err.message);
    return res.status(503).json({ error: 'Scheduled job service unavailable.' });
  }

  function jobRoute(handler) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        return await handler(req, res);
      } catch (err) {
        return sendJobError(res, err);
      }
    };
  }

  app.get('/api/jobs', requireApiAuth, jobRoute((req, res) => (
    res.json({ jobs: jobManager.list() })
  )));

  app.get('/api/jobs/schedule-preview', requireApiAuth, jobRoute((req, res) => (
    res.json(jobManager.preview(req.query.schedule, req.query.timezone))
  )));

  app.post('/api/jobs', requireApiAuth, doubleCsrfProtection, jobRoute(async (req, res) => {
    const job = await jobManager.create(req.body);
    recordHttpActivity(req);
    return res.status(201).json({ job });
  }));

  app.get('/api/jobs/:id', requireApiAuth, jobRoute((req, res) => (
    res.json({ job: jobManager.get(req.params.id) })
  )));

  app.patch('/api/jobs/:id', requireApiAuth, doubleCsrfProtection, jobRoute(async (req, res) => {
    const job = await jobManager.update(req.params.id, req.body);
    recordHttpActivity(req);
    return res.json({ job });
  }));

  app.delete('/api/jobs/:id', requireApiAuth, doubleCsrfProtection, jobRoute(async (req, res) => {
    await jobManager.delete(req.params.id);
    recordHttpActivity(req);
    return res.status(204).end();
  }));

  app.post('/api/jobs/:id/runs', requireApiAuth, doubleCsrfProtection, jobRoute(async (req, res) => {
    const run = await jobManager.runNow(req.params.id);
    recordHttpActivity(req);
    return res.status(202).json({ run });
  }));

  app.post('/api/jobs/:id/stop', requireApiAuth, doubleCsrfProtection, jobRoute(async (req, res) => {
    const run = await jobManager.stop(req.params.id);
    recordHttpActivity(req);
    return res.json({ run });
  }));

  app.get('/api/jobs/:id/runs/:runId/log', requireApiAuth, jobRoute(async (req, res) => {
    const log = await jobManager.readLog(req.params.id, req.params.runId);
    res.type('text/plain; charset=utf-8');
    return res.send(log);
  }));

  const terminalPages = readThemedView('terminal.html', ICON_SPRITE);
  app.get('/terminal', requireAuth, (req, res) => {
    recordHttpActivity(req);
    // Safari keeps cookies written by scripts for only seven days, so the server renews this one.
    if (THEMES.includes(req.cookies.theme)) {
      res.cookie('theme', req.cookies.theme, {
        maxAge: THEME_COOKIE_MAX_AGE_MS, path: '/', sameSite: 'lax', secure: config.nodeEnv === 'production',
      });
    }
    sendThemedPage(res, terminalPages.get(themeOf(req)));
  });

  app.post('/logout', requireAuth, doubleCsrfProtection, (req, res) => {
    const loginSessionId = req.sessionID;
    const idToken = req.session.idToken;
    const logoutUrl = openidClient.buildEndSessionUrl(oidcConfiguration, {
      id_token_hint: idToken,
      post_logout_redirect_uri: `${config.publicOrigin}/`,
    });
    closeLoginSockets(loginSessionId, SOCKET_CLOSE_CODES.LOGGED_OUT, 'Logged out.');
    req.session.destroy((err) => {
      if (err) {
        console.error('Session destruction error:', err);
        return res.status(500).json({ error: 'Logout failed.' });
      }
      const cookieOptions = {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.nodeEnv === 'production',
        path: '/',
      };
      res.clearCookie('terminal.sid', cookieOptions);
      res.clearCookie('terminal.csrf', cookieOptions);
      return res.json({ success: true, redirect: logoutUrl.href });
    });
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found.' });
    }
    return sendThemedPage(res.status(404), renderErrorPage(404, themeOf(req)));
  });

  app.use((err, req, res, next) => {
    if (err === invalidCsrfTokenError) {
      return res.status(403).json({ error: 'Invalid CSRF token.' });
    }
    if (req.route?.path === '/api/voice/transcriptions') {
      req.body = undefined;
      return res.status(err.type === 'entity.too.large' ? 413 : 400).json({
        error: err.type === 'entity.too.large'
          ? 'Recording exceeds the 10 MiB limit.' : 'Invalid audio upload.',
      });
    }
    if (err.type === 'entity.too.large' && req.route?.path === FILE_CONTENT_ROUTE) {
      return res.status(413).json({ error: 'This file exceeds the 5 MiB limit.' });
    }
    if (err && err.type === 'entity.too.large' && req.path === '/api/clipboard-images') {
      return res.status(413).json({ error: 'Clipboard image exceeds the 10 MiB limit.' });
    }
    return next(err);
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) {
      return next(err);
    }
    const status = err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) {
      console.error('Unhandled request error:', err);
    }
    if (req.path.startsWith('/api/')) {
      return res.status(status).json({
        error: status < 500 && err.expose ? err.message : 'Request failed.',
      });
    }
    return sendThemedPage(res.status(status), renderErrorPage(status, themeOf(req)));
  });

  let server;
  let webSocketServer;
  let heartbeatInterval;
  let stoppingPromise;

  function closeWithProtocolError(socket, message) {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify({ type: 'error', message }));
      socket.close(SOCKET_CLOSE_CODES.PROTOCOL_ERROR, message);
    }
  }

  function persistSocketActivity(socket) {
    if (!socket.activityPending || socket.skipActivityFlush) {
      return;
    }
    const activityAt = socket.authSession.lastActivityAt;
    socket.activityPending = false;
    socket.lastActivityPersistedAt = now();
    sessionStore.get(socket.loginSessionId, (getError, storedSession) => {
      if (getError || !storedSession || !storedSession.authenticated) {
        if (socket.readyState === 0 || socket.readyState === 1) {
          socket.close(SOCKET_CLOSE_CODES.AUTH_EXPIRED, 'Authentication expired.');
        }
        return;
      }
      storedSession.lastActivityAt = Math.max(
        storedSession.lastActivityAt || 0,
        activityAt,
      );
      applyApplicationSessionDeadline(storedSession);
      if ((socket.authSession.lastActivityAt || 0) <= activityAt) {
        socket.authSession = storedSession;
      }
      sessionStore.set(socket.loginSessionId, storedSession, (setError) => {
        if (setError) {
          console.error('WebSocket activity persistence error:', setError.message);
        }
      });
    });
  }

  function expireSocketAuthentication(socket) {
    socket.skipActivityFlush = true;
    sessionStore.destroy(socket.loginSessionId, () => {});
    socket.close(SOCKET_CLOSE_CODES.AUTH_EXPIRED, 'Authentication expired.');
  }

  function recordSocketActivity(socket, activityAt) {
    if (!isApplicationSessionActive(socket.authSession, activityAt)) {
      expireSocketAuthentication(socket);
      return false;
    }
    socket.authSession.lastActivityAt = activityAt;
    applyApplicationSessionDeadline(socket.authSession);
    socket.activityPending = true;
    const elapsed = activityAt - socket.lastActivityPersistedAt;
    if (!socket.lastActivityPersistedAt || elapsed >= config.websocketActivityDebounceMs) {
      persistSocketActivity(socket);
      return true;
    }
    if (!socket.activityTimer) {
      socket.activityTimer = setTimeout(() => {
        socket.activityTimer = null;
        persistSocketActivity(socket);
      }, config.websocketActivityDebounceMs - elapsed);
      socket.activityTimer.unref();
    }
    return true;
  }

  function handleTerminalSocket(socket, request, sessionId, loginSessionId, authSession) {
    socket.isAlive = true;
    socket.loginSessionId = loginSessionId;
    socket.authSession = authSession;
    socket.lastActivityPersistedAt = 0;
    socket.activityPending = false;
    socket.activityTimer = null;
    socket.skipActivityFlush = false;
    trackLoginSocket(loginSessionId, socket);
    socket.on('pong', () => {
      socket.isAlive = true;
    });

    let attached = false;
    let attaching = false;
    const attachTimer = setTimeout(() => {
      if (!attached) {
        closeWithProtocolError(socket, 'Terminal attachment timed out.');
      }
    }, ATTACH_TIMEOUT_MS);

    socket.on('message', async (rawData, isBinary) => {
      if (isBinary) {
        closeWithProtocolError(socket, 'Binary client frames are not accepted.');
        return;
      }

      let message;
      try {
        message = JSON.parse(rawData.toString('utf8'));
      } catch (err) {
        closeWithProtocolError(socket, 'Invalid terminal message.');
        return;
      }

      if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
        closeWithProtocolError(socket, 'Invalid terminal message.');
        return;
      }

      if (!attached) {
        if (attaching || message.type !== 'attach' || !isValidTerminalSize(message.cols, message.rows)) {
          closeWithProtocolError(socket, 'A valid attach message is required first.');
          return;
        }

        attaching = true;
        try {
          attached = await sessionManager.attachClient(
            sessionId,
            socket,
            loginSessionId,
            message.cols,
            message.rows,
          );
          if (!attached) {
            socket.close(SOCKET_CLOSE_CODES.SESSION_ENDED, 'Terminal session no longer exists.');
            return;
          }
          clearTimeout(attachTimer);
        } catch (err) {
          console.error('Terminal attachment error:', err.message);
          closeWithProtocolError(socket, 'Unable to attach terminal.');
        } finally {
          attaching = false;
        }
        return;
      }

      if (message.type === 'input' && typeof message.data === 'string') {
        const activityAt = now();
        if (!isApplicationSessionActive(socket.authSession, activityAt)) {
          expireSocketAuthentication(socket);
          return;
        }
        if (!sessionManager.writeInput(sessionId, socket, message.data)) {
          closeWithProtocolError(socket, 'Terminal is not attached.');
        } else {
          recordSocketActivity(socket, activityAt);
        }
        return;
      }

      if (message.type === 'binary'
        && typeof message.data === 'string'
        && isStrictBase64(message.data)) {
        const activityAt = now();
        if (!isApplicationSessionActive(socket.authSession, activityAt)) {
          expireSocketAuthentication(socket);
          return;
        }
        const data = Buffer.from(message.data, 'base64');
        if (!sessionManager.writeBinary(sessionId, socket, data)) {
          closeWithProtocolError(socket, 'Terminal is not attached.');
        } else {
          recordSocketActivity(socket, activityAt);
        }
        return;
      }

      if (message.type === 'resize' && isValidTerminalSize(message.cols, message.rows)) {
        try {
          if (!(await sessionManager.resize(sessionId, socket, message.cols, message.rows))) {
            closeWithProtocolError(socket, 'Terminal is not attached.');
          }
        } catch (err) {
          console.error('Terminal resize error:', err.message);
          closeWithProtocolError(socket, 'Unable to resize terminal.');
        }
        return;
      }

      if (message.type === 'displayed' && Number.isSafeInteger(message.bytes) && message.bytes > 0) {
        sessionManager.confirmOutput(sessionId, socket, message.bytes);
        return;
      }

      if (message.type === 'theme' && THEMES.includes(message.theme)) {
        sessionManager.setTheme(sessionId, socket, message.theme);
        return;
      }

      closeWithProtocolError(socket, 'Invalid terminal message.');
    });

    socket.on('close', () => {
      clearTimeout(attachTimer);
      clearTimeout(socket.activityTimer);
      socket.activityTimer = null;
      persistSocketActivity(socket);
      sessionManager.detachClient(sessionId, socket);
    });
  }

  async function start(startOptions = {}) {
    if (server) {
      return server;
    }

    await clipboardImageStore.initialize();
    await jobManager.initialize();
    openidClient = suppliedOpenidClient || await import('openid-client');
    oidcConfiguration = await openidClient.discovery(
      new URL(config.oidcIssuerUrl),
      config.oidcClientId,
      config.oidcClientSecret,
    );
    const oidcMetadata = oidcConfiguration.serverMetadata();
    if (typeof oidcMetadata.issuer !== 'string'
      || new URL(oidcMetadata.issuer).href !== config.oidcIssuerUrl) {
      throw new Error('OIDC discovery metadata issuer does not match OIDC_ISSUER_URL.');
    }
    const requiredEndpoints = [
      ['authorization_endpoint', oidcMetadata.authorization_endpoint],
      ['token_endpoint', oidcMetadata.token_endpoint],
      ['end_session_endpoint', oidcMetadata.end_session_endpoint],
    ];
    for (const [name, endpoint] of requiredEndpoints) {
      if (typeof endpoint !== 'string' || !endpoint) {
        throw new Error(`OIDC discovery metadata is missing ${name}.`);
      }
      try {
        const endpointUrl = new URL(endpoint);
        if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') {
          throw new Error('unsupported protocol');
        }
      } catch (err) {
        throw new Error(`OIDC discovery metadata has an invalid ${name}.`);
      }
    }
    server = http.createServer(app);
    webSocketServer = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WEBSOCKET_PAYLOAD,
      perMessageDeflate: false,
    });

    server.on('upgrade', (req, socket, head) => {
      let url;
      try {
        url = new URL(req.url, 'http://web-terminal.invalid');
      } catch (err) {
        rejectUpgrade(socket, 400, 'Invalid WebSocket URL.');
        return;
      }
      if (url.pathname !== '/ws/terminal') {
        rejectUpgrade(socket, 404, 'WebSocket endpoint not found.');
        return;
      }
      if (!hasExactSameOrigin(req, config.publicOrigin)) {
        rejectUpgrade(socket, 403, 'WebSocket origin rejected.');
        return;
      }

      sessionMiddleware(req, {}, () => {
        const upgradeAt = now();
        if (!req.session || !isApplicationSessionActive(req.session, upgradeAt)) {
          if (req.session && req.session.authenticated) {
            closeLoginSockets(req.sessionID, SOCKET_CLOSE_CODES.AUTH_EXPIRED, 'Authentication expired.');
            req.session.destroy(() => {});
          }
          rejectUpgrade(socket, 401, 'Authentication required.');
          return;
        }

        const sessionId = url.searchParams.get('session');
        if (!isValidTerminalSessionId(sessionId)) {
          rejectUpgrade(socket, 400, 'Invalid terminal session ID.');
          return;
        }
        if (!sessionManager.hasSession(sessionId)) {
          rejectUpgrade(socket, 404, 'Terminal session not found.');
          return;
        }

        webSocketServer.handleUpgrade(req, socket, head, (webSocket) => {
          handleTerminalSocket(webSocket, req, sessionId, req.sessionID, req.session);
        });
      });
    });

    heartbeatInterval = setInterval(() => {
      for (const socket of webSocketServer.clients) {
        if (!socket.isAlive) {
          socket.terminate();
          continue;
        }
        socket.isAlive = false;
        socket.ping();
        sessionStore.get(socket.loginSessionId, (err, storedSession) => {
          if (!err && storedSession) {
            storedSession.lastActivityAt = Math.max(
              storedSession.lastActivityAt || 0,
              socket.authSession.lastActivityAt || 0,
            );
            applyApplicationSessionDeadline(storedSession);
          }
          if (err || !isApplicationSessionActive(storedSession, now())) {
            socket.skipActivityFlush = true;
            sessionStore.destroy(socket.loginSessionId, () => {});
            if (socket.readyState === 0 || socket.readyState === 1) {
              socket.close(SOCKET_CLOSE_CODES.AUTH_EXPIRED, 'Authentication expired.');
            }
          } else {
            socket.authSession = storedSession;
          }
        });
      }
    }, config.heartbeatIntervalMs);
    heartbeatInterval.unref();

    const port = startOptions.port ?? config.port;
    const host = startOptions.host;
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    return server;
  }

  async function stop() {
    if (stoppingPromise) {
      return stoppingPromise;
    }
    stoppingPromise = (async () => {
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
      }
      // Before the sessions end, or browsers would report an ended shell instead of reconnecting.
      if (webSocketServer) {
        for (const socket of webSocketServer.clients) socket.close(1012, 'Server shutting down.');
        webSocketServer.close();
      }
      for (const { abort } of uploadRequests.values()) abort.abort();
      await Promise.all(uploadTasks);
      for (const abort of archiveRequests) abort.abort();
      for (const abort of voiceRequests.values()) abort.abort();
      await Promise.all([sessionManager.shutdown(), jobManager.shutdown()]);
      if (server && server.listening) {
        // Browsers and proxies hold connections open without a request, which would delay the exit
        // until the container is killed.
        const cutOff = setTimeout(() => {
          for (const socket of webSocketServer.clients) socket.terminate();
          server.closeAllConnections();
        }, SHUTDOWN_GRACE_MS);
        await new Promise((resolve) => server.close(resolve));
        clearTimeout(cutOff);
      }
    })();
    return stoppingPromise;
  }

  return {
    app,
    config,
    jobManager,
    sessionManager,
    sessionStore,
    start,
    stop,
    get server() {
      return server;
    },
  };
}

async function main() {
  let service;
  try {
    service = createWebTerminal();
    const server = await service.start();
    console.log(`web-terminal listening on port ${server.address().port}`);
  } catch (err) {
    console.error('Failed to initialize web-terminal:', err.message);
    process.exit(1);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await service.stop();
      process.exit(0);
    } catch (err) {
      console.error('Failed to shut down web-terminal:', err.message);
      process.exit(1);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main();
}

module.exports = {
  OIDC_TRANSACTION_TTL_MS,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_IDLE_TTL_MS,
  createTerminalEnvironment,
  createWebTerminal,
  getApplicationSessionDeadline,
  isApplicationSessionActive,
  isValidTerminalSessionId,
  normalizeIssuerUrl,
  normalizePublicOrigin,
};
