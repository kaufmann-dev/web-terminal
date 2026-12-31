'use strict';

const { escapeHtml } = require('./file-preview');
const { iconMarkup } = require('./icons');
const { MAX_MARKDOWN_BYTES } = require('./markdown-preview');
const { fileContentUrl, fileOpenUrl } = require('./public/js/workspace-file-urls.mjs');

function headerContent(documentPath) {
  return `<span id="markdown-editor-status" class="markdown-editor-status" role="status"></span>
      <a id="markdown-editor-preview" class="button preview-action" href="${escapeHtml(fileOpenUrl(documentPath))}" title="Preview">${iconMarkup('eye')}<span>Preview</span></a>`;
}

function editorMarkup(documentPath) {
  return `<div id="markdown-editor-alert" class="preview-alert" role="alert" hidden>
      <p id="markdown-editor-alert-text"></p>
      <button id="markdown-editor-alert-action" class="button button-small" type="button"></button>
      <button id="markdown-editor-keep" class="button button-small" type="button" hidden>Keep my version</button>
    </div>
    <textarea id="markdown-editor-text" data-content-url="${escapeHtml(fileContentUrl(documentPath))}" data-max-bytes="${MAX_MARKDOWN_BYTES}" aria-label="Markdown text" autocomplete="off" readonly></textarea>
    <script type="module" src="/static/js/markdown-editor.mjs"></script>`;
}

// The page loads the text from the content route, so it can refresh it without a page reload.
async function readMarkdownEditor(file, documentPath) {
  await file.handle.close();
  if (file.size > MAX_MARKDOWN_BYTES) {
    return { status: 413, message: 'This file exceeds the 512 KiB preview limit.', source: true, download: true };
  }
  if (!file.type?.startsWith('text/plain')) {
    return { status: 415, message: 'This file is not valid UTF-8 Markdown.', download: true };
  }
  return { headerContent: headerContent(documentPath), content: editorMarkup(documentPath), download: true };
}

module.exports = { readMarkdownEditor };
