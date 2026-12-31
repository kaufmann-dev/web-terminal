'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CONTROL_ICONS, ICON_NAMES, ICON_SPRITE, iconMarkup } = require('../icons');
const { createWebTerminal } = require('../app');
const { authenticate, cookieHeader, createFakeOpenidClient, oidcServiceOptions } = require('./oidc-test-helpers');

const projectRoot = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(projectRoot, ...parts), 'utf8');
const modules = fs.readdirSync(path.join(projectRoot, 'public', 'js')).filter((name) => name !== 'icons.mjs');

test('the sprite holds the icons the app uses and no others', async () => {
  const { PREVIEW_ICONS } = await import('../public/js/icons.mjs');
  const sources = [read('views', 'terminal.html'), read('jsonl-preview.js'), read('markdown-editor.js'), read('file-preview.js'), ...modules.map((name) => read('public', 'js', name))];
  const quoted = (source) => [...source.matchAll(/(?:'|#icon-)([a-z0-9-]+)/g)].map(([, name]) => name);
  const used = new Set([...Object.values(PREVIEW_ICONS), ...sources.flatMap(quoted)]);
  assert.deepEqual(ICON_NAMES.filter((name) => !used.has(name)), []);
  for (const source of sources) {
    for (const [, name] of source.matchAll(/(?:#icon-|\b(?:icon|iconButton|iconMarkup)\(')([a-z0-9-]+)/g)) {
      assert.ok(ICON_NAMES.includes(name), `${name} is in the sprite`);
    }
  }
  for (const name of Object.values(PREVIEW_ICONS)) assert.ok(ICON_NAMES.includes(name), name);
  assert.deepEqual([...ICON_SPRITE.matchAll(/<symbol id="icon-([a-z0-9-]+)" viewBox="0 0 24 24">/g)].map(([, name]) => name), ICON_NAMES);
});

test('icons carry shapes only and no icon is drawn by hand or with a font glyph', () => {
  assert.doesNotMatch(ICON_SPRITE, /fill=|stroke|<script|href=|style=|on[a-z]+=/);
  assert.equal(iconMarkup('x', 'extra'),
    '<svg class="icon extra" aria-hidden="true" focusable="false"><use href="#icon-x"></use></svg>');
  for (const source of [read('views', 'terminal.html'), read('jsonl-preview.js'), read('markdown-editor.js'), read('file-preview.js')]) {
    assert.doesNotMatch(source, /<path|<circle|<rect/);
  }
  for (const name of modules) {
    const source = read('public', 'js', name);
    assert.doesNotMatch(source, /createElementNS/, name);
    assert.doesNotMatch(source, /'[×›‹▲▼⋮]/, name);
  }
});

test('the stylesheet draws native controls with the icon files the server provides', async (t) => {
  const used = [...read('public', 'css', 'style.css').matchAll(/url\("\/vendor\/icons\/([a-z0-9-]+)\.svg"\)/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(used)].sort(), [...CONTROL_ICONS.keys()].sort());
  const openidClient = createFakeOpenidClient();
  const service = createWebTerminal(oidcServiceOptions({ openidClient, sessionManager: { shutdown: async () => {} } }));
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const { cookies } = await authenticate(base, openidClient);
  for (const name of CONTROL_ICONS.keys()) {
    const response = await fetch(`${base}/vendor/icons/${name}.svg`, { headers: { Cookie: cookieHeader(cookies) } });
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type'), /^image\/svg\+xml\b/, name);
    assert.match(await response.text(), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24"><path /, name);
  }
});

test('the terminal page inlines the sprite', () => {
  assert.equal(read('views', 'terminal.html').split('<!-- icons -->').length, 2);
});
