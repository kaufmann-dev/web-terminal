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
const stylesheet = read('public', 'css', 'style.css');

function block(selector) {
  const start = stylesheet.indexOf(`${selector} {\n`);
  assert.notEqual(start, -1, selector);
  return stylesheet.slice(start, stylesheet.indexOf('\n}', start) + 2);
}

const darkBlock = block(':root');
const lightBlock = block(':root[data-theme="light"]');
const printStart = stylesheet.indexOf('@media print {\n  :root {\n');
const printBlock = stylesheet.slice(printStart, stylesheet.indexOf('\n  }\n', printStart) + 4);
const tokens = (css) => Object.fromEntries([...css.matchAll(/(--[a-z-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]));

function contrast(first, second) {
  const luminance = (hex) => [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

test('both themes define the same colors and nothing else does', () => {
  const dark = tokens(darkBlock);
  const light = tokens(lightBlock);
  assert.deepEqual(Object.keys(light), Object.keys(dark));
  assert.match(darkBlock, /color-scheme: dark;/);
  assert.match(lightBlock, /color-scheme: light;/);
  assert.notEqual(printStart, -1);
  assert.match(printBlock, /color-scheme: light;/);
  assert.deepEqual(tokens(printBlock), light, 'printing uses the light theme');
  const rest = stylesheet.replace(darkBlock, '').replace(lightBlock, '').replace(printBlock, '')
    .replace('transparent, #000 32px', '');
  assert.deepEqual(rest.match(/#[0-9a-f]{3,8}\b(?=[;,\s)])|rgba?\([^)]*\)|oklch\(\d[^)]*\)/gi) ?? [], []);
  // Every token in use exists in a theme block or as a derived color.
  const derived = tokens(block('/* Derived colors */\n:root'));
  for (const [, name] of rest.matchAll(/var\((--[a-z-]+)/g)) {
    if (!/^--(?:hue|preview-|jsonl-|mobile-|diagram-)/.test(name)) assert.ok(dark[name] ?? derived[name], name);
  }
});

test('text stays readable in both themes', () => {
  for (const [name, theme] of [['dark', tokens(darkBlock)], ['light', tokens(lightBlock)]]) {
    for (const surface of ['--bg', '--panel', '--panel-raised']) {
      for (const color of ['--text', '--muted', '--accent-bright', '--error']) {
        assert.ok(contrast(theme[color], theme[surface]) >= 4.5, `${name} ${color} on ${surface}`);
      }
      for (const color of ['--accent', '--file-document', '--file-table']) {
        assert.ok(contrast(theme[color], theme[surface]) >= 3, `${name} ${color} on ${surface}`);
      }
    }
    for (const accent of ['--accent', '--accent-bright']) {
      assert.ok(contrast(theme['--on-accent'], theme[accent]) >= 4.5, `${name} --on-accent on ${accent}`);
    }
    assert.ok(contrast(theme['--on-mark'], theme['--mark']) >= 4.5, `${name} mark`);
  }
});

test('the terminal follows the theme and stays readable in light', async () => {
  const { TERMINAL_THEMES } = await import('../public/js/theme.mjs');
  assert.deepEqual(TERMINAL_THEMES.dark, {
    minimumContrastRatio: 1,
    theme: { background: '#0b0c10', foreground: '#d5d9df', cursor: '#66fcf1', selectionBackground: '#285f5c' },
  });
  assert.equal(TERMINAL_THEMES.dark.theme.background, tokens(darkBlock)['--bg']);
  const { minimumContrastRatio, theme } = TERMINAL_THEMES.light;
  assert.equal(theme.background, tokens(lightBlock)['--bg']);
  assert.equal(minimumContrastRatio, 4.5);
  const { background, cursor, cursorAccent, foreground, selectionBackground, ...ansi } = theme;
  assert.equal(Object.keys(ansi).length, 16);
  for (const [name, color] of Object.entries({ foreground, cursor, ...ansi })) {
    assert.ok(contrast(color, background) >= 4.5, name);
  }
  assert.ok(contrast(cursorAccent, cursor) >= 4.5, 'text under the cursor');
  assert.ok(contrast(foreground, selectionBackground) >= 4.5, 'selected text');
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
      assert.match(html, new RegExp(`^<!DOCTYPE html>\\n<html lang="en" data-theme="${theme}">`), label);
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
