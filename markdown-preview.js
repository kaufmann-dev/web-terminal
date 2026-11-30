'use strict';

const path = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const GithubSlugger = require('github-slugger').default;
const { isWorkspaceImage } = require('./workspace-file-store');
const { fileContentUrl, fileOpenUrl, isMarkdownFile } = require('./public/js/workspace-file-urls.mjs');

const MAX_MARKDOWN_BYTES = 512 * 1024;
const HEADING_PREFIX = 'md-';
const markdown = new MarkdownIt({ html: false, linkify: false });
const { escapeHtml } = markdown.utils;

const MARKDOWN_CSP = [
  'sandbox allow-same-origin allow-downloads',
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function localReference(url, documentPath) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return null;

  const [pathname] = url.split(/[?#]/, 1);
  const hash = url.indexOf('#');
  try {
    const segments = pathname.split('/').map(decodeURIComponent);
    if (segments.some((segment) => /[\\/\x00-\x1f\x7f]/.test(segment))) return null;
    return {
      filePath: pathname ? path.resolve(path.dirname(documentPath), segments.join('/')) : documentPath,
      fragment: hash === -1 ? null : decodeURIComponent(url.slice(hash + 1)),
    };
  } catch {
    return null;
  }
}

function linkTarget(url, documentPath) {
  if (/^https?:\/\//i.test(url) && URL.canParse(url)) return url;

  const reference = localReference(url, documentPath);
  if (!reference) return null;
  const { filePath, fragment } = reference;
  const hash = fragment === null ? ''
    : '#' + (fragment && isMarkdownFile(filePath) ? HEADING_PREFIX : '') + encodeURIComponent(fragment);
  return url.startsWith('#') ? hash : fileOpenUrl(filePath) + hash;
}

function headingText(tokens) {
  return tokens.map((token) => {
    if (token.type === 'text' || token.type === 'code_inline') return token.content;
    if (token.type === 'image') return headingText(token.children);
    return token.type === 'softbreak' || token.type === 'hardbreak' ? ' ' : '';
  }).join('');
}

markdown.renderer.rules.heading_open = (tokens, index, options, env, renderer) => {
  const text = headingText(tokens[index + 1].children);
  tokens[index].attrSet('id', HEADING_PREFIX + env.slugger.slug(text));
  return renderer.renderToken(tokens, index, options);
};

markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const target = linkTarget(token.attrGet('href'), env.documentPath);
  if (target) token.attrSet('href', target);
  else token.attrs.splice(token.attrIndex('href'), 1);
  return renderer.renderToken(tokens, index, options);
};

const renderImage = markdown.renderer.rules.image;
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const src = token.attrGet('src');
  const reference = src && !src.startsWith('#') && localReference(src, env.documentPath);
  if (!reference || !isWorkspaceImage(reference.filePath)) {
    return escapeHtml(headingText(token.children));
  }
  token.attrSet('src', fileContentUrl(reference.filePath));
  token.attrSet('loading', 'lazy');
  token.attrSet('decoding', 'async');
  return renderImage(tokens, index, options, env, renderer);
};

markdown.renderer.rules.table_open = (tokens, index, options, _env, renderer) =>
  '<div class="markdown-table" role="region" aria-label="Scrollable table" tabindex="0">'
  + renderer.renderToken(tokens, index, options);

markdown.renderer.rules.table_close = (tokens, index, options, _env, renderer) =>
  renderer.renderToken(tokens, index, options) + '</div>\n';

async function readMarkdownPreview(file, documentPath) {
  const actions = { source: true, download: true };
  const oversized = { status: 413, message: 'This file exceeds the 512 KiB preview limit.', ...actions };
  let bytes;
  try {
    if (file.size > MAX_MARKDOWN_BYTES) return oversized;
    const chunks = [];
    for await (const chunk of file.handle.createReadStream({
      start: 0, end: MAX_MARKDOWN_BYTES, autoClose: false,
    })) {
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  } finally {
    await file.handle.close();
  }
  if (bytes.length > MAX_MARKDOWN_BYTES) return oversized;

  let text;
  try {
    if (!bytes.includes(0)) text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* Invalid UTF-8. */ }
  if (text === undefined) {
    return { status: 415, message: 'This file is not valid UTF-8 Markdown.', download: true };
  }

  const content = markdown.render(text, { documentPath, slugger: new GithubSlugger() });
  return { content, message: content ? '' : 'This file is empty.', ...actions };
}

function renderMarkdownPage(documentPath, { content, message, source, download }) {
  const filename = escapeHtml(path.basename(documentPath));
  const folder = escapeHtml(path.dirname(documentPath));
  const sourceLink = source ? '<a href="' + escapeHtml(fileContentUrl(documentPath)) + '">View source</a>' : '';
  const downloadLink = download
    ? '<a href="' + escapeHtml(fileContentUrl(documentPath, { download: true })) + '" download>Download</a>' : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${filename} — Terminal</title>
  <link rel="icon" href="/static/logo.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/static/css/style.css">
</head>
<body class="dark markdown-reader">
  <header class="markdown-header">
    <div class="markdown-header-inner">
      <div class="markdown-file">
        <strong>${filename}</strong>
        <span>${folder}</span>
      </div>
      ${source || download ? '<nav aria-label="File actions">' + sourceLink + downloadLink + '</nav>' : ''}
    </div>
  </header>
  <main class="markdown-prose" aria-label="${filename}">
    ${message ? '<p class="markdown-message">' + escapeHtml(message) + '</p>' : ''}
    ${content || ''}
  </main>
</body>
</html>
`;
}

module.exports = { MARKDOWN_CSP, MAX_MARKDOWN_BYTES, readMarkdownPreview, renderMarkdownPage };
