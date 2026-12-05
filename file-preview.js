'use strict';

const path = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const { ICON_SPRITE, iconMarkup } = require('./icons');
const { PREVIEW_ICONS } = require('./public/js/icons.mjs');
const { fileContentUrl } = require('./public/js/workspace-file-urls.mjs');

const { escapeHtml } = new MarkdownIt().utils;

// Renders the page around a file preview, with the same header for every type. `content` and
// `headerContent` are trusted HTML; everything else is escaped.
function renderPreviewPage(documentPath, {
  theme, type, bodyClass, mainClass, titleTag = 'strong', stylesheets = [],
  headerContent, content, message, source, download,
}) {
  const filename = escapeHtml(path.basename(documentPath));
  const folder = escapeHtml(path.dirname(documentPath));
  const sourceLink = source ? '<a href="' + escapeHtml(fileContentUrl(documentPath)) + '">View source</a>' : '';
  const downloadLink = download
    ? '<a href="' + escapeHtml(fileContentUrl(documentPath, { download: true })) + '" download>Download</a>' : '';
  return `<!DOCTYPE html>
<html lang="en" data-theme="${theme}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${filename} — Terminal</title>
  <link rel="icon" href="/static/logo.svg" type="image/svg+xml">
  ${stylesheets.map((href) => '<link rel="stylesheet" href="' + escapeHtml(href) + '">\n  ').join('')}<link rel="stylesheet" href="/static/css/style.css">
</head>
<body class="preview-page${bodyClass ? ' ' + bodyClass : ''}">
  ${ICON_SPRITE}
  <header class="preview-header">
    <div class="preview-header-inner">
      <span class="preview-file-icon" data-preview="${type}">${iconMarkup(PREVIEW_ICONS[type])}</span>
      <div class="preview-file">
        <${titleTag}>${filename}</${titleTag}>
        <span>${folder}</span>
      </div>
      ${headerContent || ''}
      ${source || download ? '<nav aria-label="File actions">' + sourceLink + downloadLink + '</nav>' : ''}
    </div>
  </header>
  <main class="${mainClass}" aria-label="${filename}">
    ${message ? '<p class="preview-message">' + escapeHtml(message) + '</p>' : ''}
    ${content || ''}
  </main>
</body>
</html>
`;
}

module.exports = { escapeHtml, renderPreviewPage };
