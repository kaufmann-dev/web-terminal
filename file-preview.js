'use strict';

const path = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const { ICON_SPRITE, iconMarkup } = require('./icons');
const { fileContentUrl, fileEditUrl } = require('./public/js/workspace-file-urls.mjs');

const { escapeHtml } = new MarkdownIt().utils;

// For the pages that change files. They run only the application's own scripts: the content route never serves
// a workspace file with a script type.
const EDITOR_CSP = [
  'sandbox allow-same-origin allow-scripts allow-downloads allow-modals',
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

// Renders the page around a file preview, with the same header for every type. `content` and
// `headerContent` are trusted HTML; everything else is escaped.
// A framed page lies on the surface of the file viewer around it and keeps only the tools of its header,
// because the viewer shows the rest.
function renderPreviewPage(documentPath, {
  theme, bodyClass, mainClass, titleTag = 'strong', stylesheets = [],
  headerContent, content, message, edit, source, download, framed,
}) {
  const filename = escapeHtml(path.basename(documentPath));
  const folder = escapeHtml(path.dirname(documentPath));
  const action = (iconName, label, url, attributes = '') => '<a class="button preview-action" href="' + escapeHtml(url)
    + '" title="' + label + '"' + attributes + '>' + iconMarkup(iconName) + '<span>' + label + '</span></a>';
  const editLink = edit ? action('pencil', 'Edit', fileEditUrl(documentPath)) : '';
  const sourceLink = source ? action('code', 'View source', fileContentUrl(documentPath)) : '';
  const downloadLink = download
    ? action('download', 'Download', fileContentUrl(documentPath, { download: true }), ' download') : '';
  return `<!DOCTYPE html>
<html lang="en" data-accent="teal" data-theme="${theme}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${filename} — Terminal</title>
  <link rel="icon" href="/static/logo.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/static/css/theme.css">
  ${stylesheets.map((href) => '<link rel="stylesheet" href="' + escapeHtml(href) + '">\n  ').join('')}<link rel="stylesheet" href="/static/css/style.css">
</head>
<body class="${['preview-page', bodyClass, framed && 'preview-framed'].filter(Boolean).join(' ')}">
  ${framed && !headerContent ? '' : `${ICON_SPRITE}
  <header class="preview-header">
    <div class="preview-header-inner">
      ${framed ? '' : `<div class="preview-file">
        <${titleTag}>${filename}</${titleTag}>
        <span>${folder}</span>
      </div>`}
      ${headerContent || ''}
      ${!framed && (edit || source || download) ? '<nav aria-label="File actions">' + editLink + sourceLink + downloadLink + '</nav>' : ''}
    </div>
  </header>`}
  <main class="${mainClass}" aria-label="${filename}">
    ${message ? '<p class="preview-message">' + escapeHtml(message) + '</p>' : ''}
    ${content || ''}
  </main>
</body>
</html>
`;
}

module.exports = { EDITOR_CSP, escapeHtml, renderPreviewPage };
