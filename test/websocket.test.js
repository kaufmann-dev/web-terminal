'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');
const {
  SESSION_IDLE_TTL_MS,
  createTerminalEnvironment,
  createWebTerminal,
  normalizePublicOrigin,
} = require('../app');
const { SOCKET_CLOSE_CODES } = require('../terminal-session-manager');
const {
  authenticate,
  cookieHeader,
  createFakeOpenidClient,
  oidcServiceOptions,
} = require('./oidc-test-helpers');

class FakeSessionManager {
  constructor() {
    this.sessions = new Set(['0a1b2c3d']);
    this.attachedSockets = new Set();
    this.detachedSockets = new Set();
  }

  listSessions() {
    return [...this.sessions].map((id) => ({ id, label: '~', program: 'bash', directory: '~' }));
  }

  hasSession(id) {
    return this.sessions.has(id);
  }

  async deleteSession(id) {
    return this.sessions.delete(id);
  }

  async attachClient(id, socket) {
    if (!this.sessions.has(id)) return false;
    this.attachedSockets.add(socket);
    return true;
  }

  detachClient(id, socket) {
    this.attachedSockets.delete(socket);
    this.detachedSockets.add(socket);
    return true;
  }

  writeInput() {
    return true;
  }

  writeBinary() {
    return true;
  }

  async resize() {
    return true;
  }

  setTheme(_id, _socket, theme) {
    this.theme = theme;
  }

  async shutdown() {}
}

function rejectedUpgrade(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    socket.once('unexpected-response', (request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once('open', () => reject(new Error('WebSocket unexpectedly opened')));
    socket.once('error', () => {});
  });
}

function openSocket(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function waitForClose(socket) {
  return new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
}

function getStoredSessions(store) {
  return new Promise((resolve, reject) => {
    store.all((err, sessions) => (err ? reject(err) : resolve(Object.values(sessions))));
  });
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

test('WebSocket upgrades require authentication and exact same-origin', async (t) => {
  const publicOrigin = 'https://terminal.example';
  const sessionManager = new FakeSessionManager();
  const openidClient = createFakeOpenidClient();
  const service = createWebTerminal({
    ...oidcServiceOptions({ openidClient }),
    publicOrigin,
    sessionManager,
  });
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());

  const port = service.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/terminal?session=0a1b2c3d`;
  assert.equal(await rejectedUpgrade(wsUrl, { origin: publicOrigin }), 401);
  assert.equal(await rejectedUpgrade(wsUrl, {
    origin: 'https://attacker.example',
    headers: {
      'X-Forwarded-Host': 'attacker.example',
      'X-Forwarded-Proto': 'https',
    },
  }), 403);

  const { cookies, csrfToken } = await authenticate(baseUrl, openidClient);
  const headers = { Cookie: cookieHeader(cookies) };
  assert.equal(await rejectedUpgrade(wsUrl, { origin: 'https://attacker.example', headers }), 403);

  const invalidSocket = await openSocket(wsUrl, { origin: publicOrigin, headers });
  const invalidClose = waitForClose(invalidSocket);
  invalidSocket.send('{not valid json');
  assert.equal((await invalidClose).code, SOCKET_CLOSE_CODES.PROTOCOL_ERROR);

  const logoutSocket = await openSocket(wsUrl, { origin: publicOrigin, headers });
  logoutSocket.send(JSON.stringify({ type: 'attach', cols: 80, rows: 24 }));
  for (let attempt = 0; attempt < 20 && sessionManager.attachedSockets.size === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(sessionManager.attachedSockets.size, 1);
  const logoutClose = waitForClose(logoutSocket);
  const logoutResponse = await fetch(`${baseUrl}/logout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CSRF-Token': csrfToken,
      Cookie: cookieHeader(cookies),
    },
  });
  assert.equal(logoutResponse.status, 200);
  const logout = await logoutResponse.json();
  const logoutUrl = new URL(logout.redirect);
  assert.equal(logoutUrl.origin + logoutUrl.pathname, 'https://identity.example/logout');
  assert.equal(logoutUrl.searchParams.get('id_token_hint'), 'logout-id-token');
  assert.equal(logoutUrl.searchParams.get('post_logout_redirect_uri'), `${publicOrigin}/`);
  assert.equal((await getStoredSessions(service.sessionStore)).length, 0);
  assert.ok(logoutResponse.headers.getSetCookie().some((cookie) => cookie.startsWith('terminal.sid=;')));
  assert.ok(logoutResponse.headers.getSetCookie().some((cookie) => cookie.startsWith('terminal.csrf=;')));
  assert.equal((await logoutClose).code, SOCKET_CLOSE_CODES.LOGGED_OUT);
  assert.equal(sessionManager.sessions.has('0a1b2c3d'), true);
});

test('shutdown tells browsers to reconnect before it ends their sessions', async (t) => {
  const publicOrigin = 'https://terminal.example';
  const sessionManager = new FakeSessionManager();
  sessionManager.shutdown = async () => {
    for (const socket of sessionManager.attachedSockets) socket.close(SOCKET_CLOSE_CODES.SESSION_ENDED);
  };
  const openidClient = createFakeOpenidClient();
  const service = createWebTerminal({ ...oidcServiceOptions({ openidClient }), publicOrigin, sessionManager });
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());
  const address = `127.0.0.1:${service.server.address().port}`;
  const { cookies } = await authenticate(`http://${address}`, openidClient);
  const socket = await openSocket(`ws://${address}/ws/terminal?session=0a1b2c3d`, {
    origin: publicOrigin, headers: { Cookie: cookieHeader(cookies) },
  });
  socket.send(JSON.stringify({ type: 'attach', cols: 80, rows: 24 }));
  await waitFor(() => sessionManager.attachedSockets.size === 1, 'The browser did not attach.');
  const closed = waitForClose(socket);
  await service.stop();
  assert.equal((await closed).code, 1012);
});

test('PUBLIC_ORIGIN accepts only normalized HTTP(S) origins', () => {
  assert.equal(normalizePublicOrigin('https://terminal.example:443/'), 'https://terminal.example');
  assert.equal(normalizePublicOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizePublicOrigin('https://terminal.example/path'), null);
  assert.equal(normalizePublicOrigin('https://user@terminal.example'), null);
  assert.equal(normalizePublicOrigin('file:///tmp/terminal'), null);
});

test('WebSocket input activity is debounced and heartbeat expiry closes only the client', async (t) => {
  let currentTime = 1_800_000_000_000;
  const publicOrigin = 'https://terminal.example';
  const sessionManager = new FakeSessionManager();
  const openidClient = createFakeOpenidClient();
  const service = createWebTerminal({
    ...oidcServiceOptions({ openidClient }),
    publicOrigin,
    now: () => currentTime,
    heartbeatIntervalMs: 20,
    websocketActivityDebounceMs: 1000,
    sessionManager,
  });
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());

  const port = service.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const { cookies } = await authenticate(baseUrl, openidClient);
  const initialSession = (await getStoredSessions(service.sessionStore))[0];
  const socket = await openSocket(
    `ws://127.0.0.1:${port}/ws/terminal?session=0a1b2c3d`,
    { origin: publicOrigin, headers: { Cookie: cookieHeader(cookies) } },
  );
  socket.send(JSON.stringify({ type: 'attach', cols: 80, rows: 24 }));
  await waitFor(() => sessionManager.attachedSockets.size === 1, 'socket did not attach');
  socket.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
  socket.send(JSON.stringify({ type: 'theme', theme: 'light' }));
  await waitFor(() => sessionManager.theme === 'light', 'theme was not passed on');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await getStoredSessions(service.sessionStore))[0].lastActivityAt,
    initialSession.lastActivityAt);

  currentTime += 100;
  socket.send(JSON.stringify({ type: 'input', data: 'a' }));
  await waitFor(async () => (
    (await getStoredSessions(service.sessionStore))[0]?.lastActivityAt === currentTime
  ), 'first input activity was not persisted');
  const firstActivityAt = currentTime;

  currentTime += 1;
  socket.send(JSON.stringify({ type: 'binary', data: Buffer.from('b').toString('base64') }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await getStoredSessions(service.sessionStore))[0].lastActivityAt, firstActivityAt);

  const closePromise = waitForClose(socket);
  currentTime += SESSION_IDLE_TTL_MS;
  const closed = await closePromise;
  assert.equal(closed.code, SOCKET_CLOSE_CODES.AUTH_EXPIRED);
  assert.equal(sessionManager.sessions.has('0a1b2c3d'), true);
  assert.equal((await getStoredSessions(service.sessionStore)).length, 0);
});

test('terminal uses a persistent npm prefix and exposes Homebrew tools', () => {
  const originalPath = process.env.PATH;
  process.env.PATH = '/opt/toolchain/bin:/usr/bin';
  try {
    const environment = createTerminalEnvironment({
      terminalHome: '/terminal-home',
      terminalWorkdir: '/terminal-workdir',
    });
    assert.deepEqual(environment.PATH.split(path.delimiter), [
      '/terminal-home/.local/bin',
      path.join(__dirname, '..', 'node_modules', '.bin'),
      '/usr/local/bin',
      '/opt/toolchain/bin',
      '/usr/bin',
      '/terminal-home/.linuxbrew/bin',
      '/terminal-home/.linuxbrew/sbin',
    ]);
    assert.equal(environment.NPM_CONFIG_PREFIX, '/terminal-home/.local');
  } finally {
    process.env.PATH = originalPath;
  }
});

test('startup chezmoi environment removes the same server settings as the terminal environment', () => {
  const startupScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'start.sh'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const scriptNames = startupScript
    .match(/server_only_environment=\(([^)]*)\)/)[1]
    .trim()
    .split(/\s+/);
  assert.match(startupScript, /unset_environment=\(-u SESSION_SECRET -u ELEVENLABS_API_KEY\)/);
  const appNames = [...appSource.match(/SERVER_ONLY_ENVIRONMENT = \[([^\]]*)\]/)[1].matchAll(/'([A-Z_]+)'/g)]
    .map((match) => match[1]);
  assert.deepEqual(scriptNames, appNames);
});

test('terminal environment retains Fontconfig, pins UTF-8, and removes server credentials and settings', () => {
  const overrides = {
    LANG: 'C',
    LC_CTYPE: 'C',
    LC_ALL: 'C',
    OIDC_ISSUER_URL: 'https://identity.example/application/o/web-terminal/',
    OIDC_CLIENT_ID: 'client-id',
    OIDC_CLIENT_SECRET: 'secret-client',
    OIDC_PRIVATE_EXTENSION: 'private-value',
    SESSION_SECRET: 'secret-session',
    ELEVENLABS_API_KEY: 'secret-voice',
    NODE_ENV: 'production',
    PORT: '3000',
    HOST: '0.0.0.0',
    PUBLIC_ORIGIN: 'https://terminal.example',
    TRUST_PROXY: 'true',
    WEB_TERMINAL_PREVIEWS: '/tmp/previews-outer/0a1b2c3d',
    SOURCE_COMMIT: 'abc123',
    COOLIFY_BRANCH: 'main',
    COOLIFY_CONTAINER_NAME: 'web-terminal-container',
    COOLIFY_FQDN: 'terminal.example',
    COOLIFY_RESOURCE_UUID: 'resource-uuid',
    COOLIFY_URL: 'https://terminal.example',
    FONTCONFIG_FILE: '/etc/fonts/fonts.conf',
    FONTCONFIG_PATH: '/etc/fonts',
    LIBGL_DRIVERS_PATH: '/usr/lib64/dri',
    XDG_DATA_DIRS: '/usr/local/share:/usr/share',
    BUILDAH_ISOLATION: 'chroot',
    _CONTAINERS_USERNS_CONFIGURED: '',
    CONTAINERS_CONF: '/etc/containers/web-terminal-containers.conf',
    CONTAINERS_STORAGE_CONF: '/etc/containers/web-terminal-storage.conf',
    DOCKER_HOST: 'unix:///tmp/web-terminal-runtime-1000/podman/podman.sock',
  };
  const originals = Object.fromEntries(
    Object.keys(overrides).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, overrides);

  try {
    const environment = createTerminalEnvironment({
      terminalHome: '/terminal-home',
      terminalWorkdir: '/terminal-workdir',
    });

    assert.equal(
      environment.FONTCONFIG_FILE,
      '/etc/fonts/fonts.conf',
    );
    assert.equal(environment.FONTCONFIG_PATH, '/etc/fonts');
    assert.equal(environment.LIBGL_DRIVERS_PATH, '/usr/lib64/dri');
    assert.equal(
      environment.XDG_DATA_DIRS,
      '/usr/local/share:/usr/share',
    );
    assert.equal(environment.BUILDAH_ISOLATION, 'chroot');
    assert.equal(environment._CONTAINERS_USERNS_CONFIGURED, '');
    assert.equal(
      environment.CONTAINERS_CONF,
      '/etc/containers/web-terminal-containers.conf',
    );
    assert.equal(
      environment.CONTAINERS_STORAGE_CONF,
      '/etc/containers/web-terminal-storage.conf',
    );
    assert.equal(
      environment.DOCKER_HOST,
      'unix:///tmp/web-terminal-runtime-1000/podman/podman.sock',
    );
    assert.equal(environment.LANG, 'C.UTF-8');
    assert.equal(environment.LC_CTYPE, 'C.UTF-8');
    assert.equal(Object.hasOwn(environment, 'LC_ALL'), false);
    assert.equal(Object.hasOwn(environment, 'OIDC_ISSUER_URL'), false);
    assert.equal(Object.hasOwn(environment, 'OIDC_CLIENT_ID'), false);
    assert.equal(Object.hasOwn(environment, 'OIDC_CLIENT_SECRET'), false);
    assert.equal(Object.hasOwn(environment, 'OIDC_PRIVATE_EXTENSION'), false);
    assert.equal(Object.hasOwn(environment, 'SESSION_SECRET'), false);
    assert.equal(Object.hasOwn(environment, 'ELEVENLABS_API_KEY'), false);
    for (const name of [
      'NODE_ENV',
      'PORT',
      'HOST',
      'PUBLIC_ORIGIN',
      'TRUST_PROXY',
      'SOURCE_COMMIT',
      'WEB_TERMINAL_PREVIEWS',
      'COOLIFY_BRANCH',
      'COOLIFY_CONTAINER_NAME',
      'COOLIFY_FQDN',
      'COOLIFY_RESOURCE_UUID',
      'COOLIFY_URL',
    ]) {
      assert.equal(Object.hasOwn(environment, name), false, name);
    }
  } finally {
    for (const [name, value] of Object.entries(originals)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('CentOS image provides current GUI, rootless Podman, and terminal development tools', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(__dirname, '..', '.dockerignore'), 'utf8');
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
  );
  const railpackInstaller = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'install-railpack.sh'),
    'utf8',
  );
  const podmanInstaller = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'install-rootless-podman.sh'),
    'utf8',
  );
  const podmanStorage = fs.readFileSync(
    path.join(__dirname, '..', 'config', 'containers', 'storage.conf'),
    'utf8',
  );
  const podmanContainers = fs.readFileSync(
    path.join(__dirname, '..', 'config', 'containers', 'containers.conf'),
    'utf8',
  );
  const podmanMounts = fs.readFileSync(
    path.join(__dirname, '..', 'config', 'containers', 'mounts.conf'),
    'utf8',
  );
  const startupScript = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'start.sh'),
    'utf8',
  );
  const podmanStorageInitializer = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'initialize-podman6-storage.sh'),
    'utf8',
  );
  const terminalBashRc = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'terminal.bashrc'),
    'utf8',
  );
  const xdotoolInstaller = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'install-xdotool.sh'),
    'utf8',
  );

  assert.match(dockerfile, /^FROM quay\.io\/centos\/centos:stream10$/m);
  assert.match(dockerfile, /^\s*&& dnf config-manager --set-enabled crb \\$/m);
  for (const imagePackage of [
    'cage',
    'catatonit',
    'chromium',
    'file',
    'fuse-overlayfs',
    'mesa-dri-drivers',
    'nodejs26',
    'nodejs26-full-i18n',
    'nodejs26-npm',
    'passt',
    'podman',
    'python3-pyyaml',
    'uv',
    'xwayland-run',
  ]) {
    assert.match(
      dockerfile,
      new RegExp(`^\\s+${imagePackage.replaceAll('-', '\\-')}\\s+\\\\$`, 'm'),
    );
  }
  assert.match(
    dockerfile,
    /ln --symbolic \/usr\/bin\/node-26 \/usr\/local\/bin\/node/,
  );
  assert.match(
    dockerfile,
    /ln --symbolic \/usr\/bin\/npm-26 \/usr\/local\/bin\/npm/,
  );
  assert.equal(
    dockerfile.includes(
      "'s/^[[:space:]]*Compositor[[:space:]]*=.*$/    Compositor = cage/'",
    ),
    true,
  );
  assert.equal(
    dockerfile.includes(
      'config.defaults().get("compositor") != "cage"',
    ),
    true,
  );
  for (const imageCommand of [
    "python3 -c 'import yaml'",
    // The distribution's nodejs26 ships only English ICU data; without nodejs26-full-i18n,
    // Intl.Segmenter crashes the process and non-English locales silently fall back to English.
    `node -e 'if ([...new Intl.Segmenter().segment("ab")].length !== 2 || new Date(0).toLocaleDateString("de-AT", { timeZone: "UTC" }) !== "1.1.1970") process.exit(1)'`,
    'npm ci --omit=dev',
    `node -e 'require("node-pty")'`,
    './node_modules/.bin/agent-browser --version',
    'bash scripts/install-railpack.sh',
    'bash scripts/install-rootless-podman.sh',
  ]) {
    assert.equal(dockerfile.includes(imageCommand), true);
  }
  for (const [name, value] of [
    ['FONTCONFIG_FILE', '/etc/fonts/fonts.conf'],
    ['FONTCONFIG_PATH', '/etc/fonts'],
    ['LIBGL_DRIVERS_PATH', '/usr/lib64/dri'],
    ['XDG_DATA_DIRS', '/usr/local/share:/usr/share'],
  ]) {
    assert.match(dockerfile, new RegExp(`^ENV ${name}="${value}"$`, 'm'));
  }
  assert.doesNotMatch(dockerfile, /(?:apt-get|slirp4netns|\/nix\/|nix-env)/);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'railpack.json')), false);
  assert.match(dockerignore, /^\.env$/m);
  assert.match(dockerignore, /^\.git$/m);
  assert.match(dockerignore, /^node_modules$/m);

  assert.equal(packageJson.engines.node, '26.x');
  assert.match(packageJson.dependencies['agent-browser'], /^\d+\.\d+\.\d+$/);
  assert.match(packageJson.dependencies.pnpm, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(packageJson.allowScripts, {
    [`agent-browser@${packageJson.dependencies['agent-browser']}`]: true,
    [`node-pty@${packageJson.dependencies['node-pty']}`]: true,
  });

  assert.match(railpackInstaller, /^readonly RAILPACK_VERSION="0\.43\.0"$/m);
  assert.match(railpackInstaller, /sha256sum --check --strict/);
  assert.match(xdotoolInstaller, /^readonly XDOTOOL_VERSION="4\.20260303\.1"$/m);
  assert.match(
    xdotoolInstaller,
    /^readonly XDOTOOL_SHA256="c1f971a384da588eb99ca0755fc4300316d49c1e612537e3f1de52215e104fa3"$/m,
  );
  assert.match(xdotoolInstaller, /sha256sum --check --strict/);

  assert.match(podmanInstaller, /^\s*remove_subid_ranges \/etc\/subuid$/m);
  assert.match(podmanInstaller, /^\s*remove_subid_ranges \/etc\/subgid$/m);
  assert.match(podmanInstaller, /^\s*usermod --groups "" "\$TERMINAL_USER"$/m);
  assert.match(podmanInstaller, /^\s*cp -- "\$filtered_file" "\$file"$/m);
  assert.doesNotMatch(podmanInstaller, /SUBID_(?:START|COUNT)/);
  assert.match(podmanInstaller, /Podman 6 or newer is required/);
  assert.match(podmanInstaller, /slirp4netns must not be installed; Podman 6 uses pasta\./);
  assert.match(podmanInstaller, /\/usr\/libexec\/podman\/netavark/);
  assert.match(podmanInstaller, /\/usr\/libexec\/podman\/aardvark-dns/);
  assert.match(podmanInstaller, /podman --version/);
  assert.doesNotMatch(podmanInstaller, /podman version --format/);
  assert.match(
    podmanInstaller,
    /"\$APP_ROOT\/config\/containers\/mounts\.conf" \\\n\s+\/etc\/containers\/mounts\.conf/,
  );

  assert.match(podmanStorage, /^ignore_chown_errors = "true"$/m);
  assert.match(podmanMounts, /Intentionally empty/);
  assert.doesNotMatch(podmanMounts, /\/usr\/share\/rhel\/secrets:\/run\/secrets/);
  assert.match(podmanContainers, /^database_backend = "sqlite"$/m);
  assert.match(podmanContainers, /^\[network\]$/m);
  assert.match(podmanContainers, /^default_rootless_network_cmd = "pasta"$/m);
  assert.match(podmanContainers, /^network_backend = "netavark"$/m);
  assert.match(podmanContainers, /^rootless_port_forwarder = "rootlessport"$/m);

  assert.match(startupScript, /\{\{\.Host\.DatabaseBackend\}\}/);
  assert.match(
    startupScript,
    /readonly TERMINAL_PATH="\$TERMINAL_HOME_VALUE\/\.local\/bin:\$APP_ROOT\/node_modules\/\.bin:/,
  );
  assert.match(
    startupScript,
    /readonly NPM_CONFIG_PREFIX_VALUE="\$TERMINAL_HOME_VALUE\/\.local"/,
  );
  assert.match(
    startupScript,
    /"NPM_CONFIG_PREFIX=\$NPM_CONFIG_PREFIX_VALUE"/,
  );
  assert.match(startupScript, /\{\{\.Host\.NetworkBackend\}\}/);
  assert.match(startupScript, /\{\{\.Host\.RootlessNetworkCmd\}\}/);
  assert.match(startupScript, /\{\{\.Host\.RootlessPortForwarder\}\}/);
  assert.match(startupScript, /\{\{\.Host\.NetworkBackendInfo\.Path\}\}/);
  assert.match(startupScript, /\{\{\.Host\.NetworkBackendInfo\.DNS\.Path\}\}/);
  assert.match(startupScript, /\{\{\.Host\.Pasta\.Executable\}\}/);
  assert.match(startupScript, /readonly PODMAN_MOUNTS_CONF="\/etc\/containers\/mounts\.conf"/);
  assert.match(startupScript, /podman --version 2>\/dev\/null/);
  assert.doesNotMatch(startupScript, /podman version --format/);
  assert.doesNotMatch(startupScript, /podman system migrate/);
  assert.match(
    startupScript,
    /bash "\$APP_ROOT\/scripts\/initialize-podman6-storage\.sh"/,
  );
  const podmanResetCall = startupScript.indexOf(
    '\n  initialize_clean_podman6_storage\n',
  );
  assert.ok(podmanResetCall > startupScript.indexOf('podman --version'));
  assert.ok(podmanResetCall < startupScript.indexOf("podman info \\\n"));
  assert.match(
    podmanStorageInitializer,
    /readonly PODMAN_STORAGE_RESET_MARKER="\$WEB_TERMINAL_STATE_DIR\/podman6-storage-reset-v1"/,
  );
  assert.match(
    podmanStorageInitializer,
    /readonly PODMAN_STORAGE_ROOT="\$XDG_DATA_HOME_VALUE\/containers\/storage"/,
  );
  assert.match(podmanStorageInitializer, /require_descendant_path/);
  assert.match(
    podmanStorageInitializer,
    /find "\$state_path" -xdev -depth -delete/,
  );
  assert.doesNotMatch(podmanStorageInitializer, /rm\s+(?:-[^\s]*r|--recursive)/);
  assert.match(
    startupScript,
    /Rootless Podman must use the Netavark network backend/,
  );
  assert.match(
    startupScript,
    /Rootless Podman must use pasta for rootless networking/,
  );
  assert.match(
    startupScript,
    /Rootless Podman must use rootlessport for bridge port forwarding/,
  );
  // Node does not reap orphans, so without an init as PID 1 every one stays a zombie.
  assert.match(startupScript, /exec setpriv [\s\S]*\/usr\/libexec\/catatonit\/catatonit -- node app\.js\nfi/);
  assert.match(startupScript, /\[\[ ! -c \/dev\/net\/tun \]\]/);
  assert.match(startupScript, /unshare --mount --pid --fork/);
  assert.match(
    startupScript,
    /Nested proc mounts are blocked; add --security-opt systempaths=unconfined to Coolify Custom Docker Options\./,
  );
  assert.match(
    startupScript,
    /readonly PODMAN_API_SOCKET="\$XDG_RUNTIME_DIR_VALUE\/podman\/podman\.sock"/,
  );
  assert.match(
    startupScript,
    /readonly DOCKER_HOST_VALUE="unix:\/\/\$PODMAN_API_SOCKET"/,
  );
  assert.match(
    startupScript,
    /podman system service --time=0 "\$DOCKER_HOST_VALUE"/,
  );
  assert.match(
    startupScript,
    /^\s*export DOCKER_HOST="\$DOCKER_HOST_VALUE"$/m,
  );
  assert.match(
    startupScript,
    /sync_dotfiles\s+start_rootless_podman_api/,
  );
  assert.match(
    startupScript,
    /Rootless Podman did not detect an executable pasta network helper\./,
  );
  assert.match(
    startupScript,
    /^configure_rootless_podman_environment\(\) \{[\s\S]*?^}$/m,
  );
  assert.match(startupScript, /^\s*export BUILDAH_ISOLATION=chroot$/m);
  assert.match(startupScript, /^\s*export _CONTAINERS_USERNS_CONFIGURED=$/m);
  assert.match(
    startupScript,
    /^\s*export CONTAINERS_CONF="\$PODMAN_CONTAINERS_CONF"$/m,
  );
  assert.match(
    startupScript,
    /^\s*export CONTAINERS_STORAGE_CONF="\$PODMAN_STORAGE_CONF"$/m,
  );
  assert.match(
    startupScript,
    /if is_container_environment; then\s+configure_rootless_podman_environment\s+validate_rootless_podman\s+run_in_terminal_environment timeout [^\r\n]+"[$]APP_ROOT\/scripts\/install-homebrew\.sh"/,
  );
  assert.doesNotMatch(terminalBashRc, /\/etc\/bash\.bashrc/);
  assert.doesNotMatch(terminalBashRc, /\/etc\/bashrc/);
  assert.match(terminalBashRc, /^\s*source "\$HOME\/\.bashrc"$/m);
  assert.equal(
    terminalBashRc.endsWith(
      "fi\n\nunset PROMPT_DIRTRIM\nPS1='\\u:\\w\\$ '\n",
    ),
    true,
  );
});
