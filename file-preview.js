'use strict';

const path = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const { ICON_SPRITE, iconMarkup } = require('./icons');
const { fileContentUrl } = require('./public/js/workspace-file-urls.mjs');

const { escapeHtml } = new MarkdownIt().utils;

// Renders the page around a file preview, with the same header for every type. `content` and
// `headerContent` are trusted HTML; everything else is escaped.
// A framed page lies on the surface of the file viewer around it and keeps only the tools of its header,
// because the viewer shows the rest.
function renderPreviewPage(documentPath, {
  theme, bodyClass, mainClass, titleTag = 'strong', stylesheets = [],
  headerContent, content, message, source, download, framed,
}) {
  const filename = escapeHtml(path.basename(documentPath));
  const folder = escapeHtml(path.dirname(documentPath));
  const action = (iconName, label, url, attributes = '') => '<a class="button preview-action" href="' + escapeHtml(url)
    + '" title="' + label + '"' + attributes + '>' + iconMarkup(iconName) + '<span>' + label + '</span></a>';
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
      ${!framed && (source || download) ? '<nav aria-label="File actions">' + sourceLink + downloadLink + '</nav>' : ''}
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

module.exports = { escapeHtml, renderPreviewPage };
