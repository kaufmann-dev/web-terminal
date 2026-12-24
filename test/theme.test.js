'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWebTerminal } = require('../app');
const { authenticate, cookieHeader, createFakeOpenidClient, oidcServiceOptions } = require('./oidc-test-helpers');

const projectRoot = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(projectRoot, ...parts), 'utf8');
const theme = read('public', 'css', 'theme.css');
const stylesheet = read('public', 'css', 'style.css');

function block(css, selector) {
  const start = css.indexOf(`${selector} {\n`);
  assert.notEqual(start, -1, selector);
  return css.slice(start + selector.length + 3, css.indexOf('\n}', start) + 1);
}

const tokens = (css) => Object.fromEntries([...css.matchAll(/(--[a-z0-9-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]));
const printStart = stylesheet.indexOf('@media print {\n  :root {\n');
const printBlock = stylesheet.slice(printStart, stylesheet.indexOf('\n  }\n', printStart) + 4);

function contrast(first, second) {
  const luminance = (hex) => [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

test('every color comes from the shared theme', () => {
  assert.notEqual(printStart, -1);
  const rest = stylesheet.replace(printBlock, '').replace(/\/\*[\s\S]*?\*\//g, '').replace('transparent, #000 32px', '');
  assert.deepEqual(rest.match(/#[0-9a-f]{3,8}\b(?=[;,\s)])|rgba?\([^)]*\)|oklch\(\d[^)]*\)/gi) ?? [], []);

  const shared = tokens(theme);
  const own = new Set([...rest.matchAll(/(--[a-z0-9-]+):/g)].map(([, name]) => name));
  // The diagram library reads these two names with a meaning of its own.
  assert.deepEqual([...own].filter((name) => name in shared), ['--accent', '--muted']);
  const setByScripts = ['--jsonl-gutter', '--mobile-visual-viewport-offset-top', '--diagram-width'];
  for (const [, name] of rest.matchAll(/var\((--[a-z0-9-]+)/g)) {
    assert.ok(name in shared || own.has(name) || setByScripts.includes(name), name);
  }
});

test('printing uses the light theme', () => {
  const light = block(theme, ':root,\n.light,\n[data-theme="light"]');
  assert.match(printBlock, /color-scheme: light;/);
  assert.deepEqual(tokens(printBlock), tokens(light));
});

test('the terminal follows the theme and stays readable', async () => {
  const { TERMINAL_THEMES } = await import('../public/js/theme.mjs');
  const accent = tokens(block(theme, '[data-accent="teal"]'));
  assert.equal(TERMINAL_THEMES.dark.theme.background, accent['--brand-bg']);
  assert.equal(TERMINAL_THEMES.dark.theme.cursor, accent['--brand-dark']);
  assert.equal(TERMINAL_THEMES.light.theme.background, '#ffffff');
  assert.equal(TERMINAL_THEMES.light.theme.cursor, accent['--brand-light']);
  // Programs choose colors for a dark background, so only the light theme corrects them.
  assert.equal(TERMINAL_THEMES.dark.minimumContrastRatio, 1);
  assert.equal(TERMINAL_THEMES.light.minimumContrastRatio, 4.5);
  for (const [mode, { theme: colors }] of Object.entries(TERMINAL_THEMES)) {
    const { background, cursor, cursorAccent, foreground, selectionBackground, ...ansi } = colors;
    assert.equal(Object.keys(ansi).length, 16);
    for (const [name, color] of Object.entries({ foreground, ...ansi })) {
      if (mode === 'dark' && name === 'black') continue;
      assert.ok(contrast(color, background) >= 4.5, `${mode} ${name}`);
    }
    assert.ok(contrast(cursorAccent, cursor) >= 4.5, `${mode} text under the cursor`);
    assert.ok(contrast(foreground, selectionBackground) >= 4.5, `${mode} selected text`);
  }
  assert.doesNotMatch(read('public', 'js', 'terminal.js'), /#[0-9a-f]{6}/i);
  assert.equal(read('views', 'terminal.html').split('data-theme').length, 2, 'only the page itself has a theme');
});

test('the cookie is read like the server reads it', async () => {
  const { themeFromCookie } = await import('../public/js/theme.mjs');
  assert.equal(themeFromCookie('terminal.csrf=a; theme=light'), 'light');
  for (const cookies of ['', 'theme=dark', 'theme=lightly', 'other-theme=light', 'a=theme=light']) {
    assert.equal(themeFromCookie(cookies), 'dark', cookies);
  }
});

test('every page is served in the theme of its cookie', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'web-terminal-theme-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'notes.md'), '# Notes');
  fs.writeFileSync(path.join(directory, 'table.jsonl'), '{"a":1}\n');
  const openidClient = createFakeOpenidClient();
  const service = createWebTerminal(oidcServiceOptions({
    openidClient, terminalWorkdir: directory, terminalHome: directory, sessionManager: { shutdown: async () => {} },
  }));
  await service.start({ port: 0, host: '127.0.0.1' });
  t.after(() => service.stop());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const { cookies } = await authenticate(base, openidClient);
  const content = `/api/files/content${directory}`;
  const pages = [
    ['/', false], ['/terminal', true], ['/does-not-exist', true],
    [`${content}/notes.md?view=markdown`, true], [`${content}/table.jsonl?view=jsonl`, true],
    [`${content}/missing.md?view=markdown`, true],
  ];
  for (const [cookie, theme] of [['light', 'light'], ['dark', 'dark'], ['"><b>', 'dark'], [null, 'dark']]) {
    for (const [url, signedIn] of pages) {
      const header = [signedIn && cookieHeader(cookies), cookie && `theme=${encodeURIComponent(cookie)}`].filter(Boolean).join('; ');
      const response = await fetch(base + url, { headers: { Cookie: header }, redirect: 'manual' });
      const html = await response.text();
      const label = `${url} with ${cookie}`;
      assert.match(html, new RegExp(`^<!DOCTYPE html>\\n<html lang="en" data-accent="teal" data-theme="${theme}">`), label);
      assert.match(response.headers.get('cache-control'), /^no-(?:cache|store)$/, label);
      assert.doesNotMatch(html, /class="dark|<script(?![^>]* src=)/, label);
      const renewed = response.headers.getSetCookie().find((value) => value.startsWith('theme='));
      if (url === '/terminal' && (cookie === 'light' || cookie === 'dark')) {
        assert.match(renewed, new RegExp(`^theme=${theme}; Max-Age=31536000; Path=/; Expires=[^;]+; SameSite=Lax$`), label);
      } else {
        assert.equal(renewed, undefined, label);
      }
    }
  }
});
