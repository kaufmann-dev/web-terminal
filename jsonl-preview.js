'use strict';

const { escapeHtml } = require('./file-preview');
const { fileContentUrl } = require('./public/js/workspace-file-urls.mjs');

const MAX_JSONL_BYTES = 5 * 1024 * 1024;

// The page runs only the application's own scripts: the content route never serves a workspace
// file with a script type.
const JSONL_CSP = [
  'sandbox allow-same-origin allow-scripts allow-downloads allow-modals',
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const icon = (path) => `<svg class="jsonl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${path}"/></svg>`;
const TABLE_ICON = icon('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5M5 12h14M5 16.5h14M11 12v9');
const UNDO_ICON = icon('M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3');
const REDO_ICON = icon('m15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h3');
const FILTER_ICON = icon('M4 5h16l-6.5 7.5V19l-3 1.5v-8L4 5Z');
const WRAP_ICON = icon('M4 6h16M4 12h13a3 3 0 0 1 0 6h-4m0 0 2.5-2.5M13 18l2.5 2.5M4 18h5');

const HEADER_ICON = `<span class="jsonl-file-icon">${TABLE_ICON}</span>`;
const HEADER_CONTENT = `<div class="jsonl-find">
        <input id="jsonl-search" type="search" placeholder="Search all columns" aria-label="Search all columns" autocomplete="off" autocapitalize="none" spellcheck="false">
        <button id="jsonl-clear" class="jsonl-button" type="button" hidden>Clear filters</button>
      </div>
      <div class="jsonl-tools">
        <button id="jsonl-undo" class="jsonl-button" type="button" aria-label="Undo" title="Undo (Ctrl+Z)" disabled>${UNDO_ICON}</button>
        <button id="jsonl-redo" class="jsonl-button" type="button" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled>${REDO_ICON}</button>
        <button id="jsonl-toggle-filters" class="jsonl-button" type="button" aria-label="Filters" aria-pressed="true" title="Show or hide the filter row">${FILTER_ICON}<span>Filters</span><span id="jsonl-filter-count" class="jsonl-filter-count"></span></button>
        <button id="jsonl-toggle-wrap" class="jsonl-button" type="button" aria-label="Wrap text" aria-pressed="false" title="Show long text on several lines">${WRAP_ICON}<span>Wrap text</span></button>
      </div>`;

// The sandbox blocks form submission, so the column dialog has no form.
function tableMarkup(documentPath) {
  return `<div id="jsonl" class="jsonl" data-content-url="${escapeHtml(fileContentUrl(documentPath))}" data-max-bytes="${MAX_JSONL_BYTES}">
      <div id="jsonl-alert" class="jsonl-alert" role="alert" hidden>
        <p id="jsonl-alert-text"></p>
        <button id="jsonl-alert-action" class="jsonl-button" type="button"></button>
      </div>
      <div id="jsonl-scroll" class="jsonl-scroll">
        <table id="jsonl-grid" class="jsonl-grid" role="grid" aria-label="Rows" hidden>
          <colgroup></colgroup>
          <thead></thead>
          <tbody></tbody>
          <tfoot></tfoot>
        </table>
        <div id="jsonl-empty" class="jsonl-empty">
          <p id="jsonl-empty-text">Loading…</p>
          <button id="jsonl-empty-action" class="jsonl-button" type="button" hidden></button>
        </div>
        <button id="jsonl-more" class="jsonl-button jsonl-more" type="button" hidden>Show more rows</button>
      </div>
      <footer class="jsonl-footer">
        <span id="jsonl-count" role="status"></span>
        <button id="jsonl-hidden" class="jsonl-button" type="button" popovertarget="jsonl-hidden-details" hidden></button>
        <span id="jsonl-status" role="status"></span>
        <span id="jsonl-stats" class="jsonl-stats"></span>
      </footer>
      <p id="jsonl-hidden-details" class="jsonl-popover" popover></p>
      <div id="jsonl-menu" class="jsonl-popover jsonl-menu" popover role="menu"></div>
      <dialog id="jsonl-column-dialog" class="app-dialog" aria-labelledby="jsonl-column-title">
        <div class="app-dialog-header"><h2 id="jsonl-column-title"></h2></div>
        <div class="app-dialog-body">
          <p id="jsonl-column-error" class="app-dialog-error" role="alert" hidden></p>
          <label class="app-dialog-label" for="jsonl-column-name">Column name</label>
          <input id="jsonl-column-name" type="text" autocomplete="off" autocapitalize="none" spellcheck="false">
        </div>
        <div class="app-dialog-footer">
          <p class="app-dialog-status"></p>
          <div class="app-dialog-actions">
            <button id="jsonl-column-cancel" type="button">Cancel</button>
            <button id="jsonl-column-save" class="btn-dialog-primary" type="button"></button>
          </div>
        </div>
      </dialog>
    </div>
    <script type="module" src="/static/js/jsonl-table.mjs"></script>`;
}

// The page loads the rows from the content route, so it can refresh them without a page reload.
async function readJsonlPreview(file, documentPath) {
  await file.handle.close();
  if (file.size > MAX_JSONL_BYTES) {
    return { status: 413, message: 'This file exceeds the 5 MiB table limit.', source: true, download: true };
  }
  if (!file.type?.startsWith('text/plain')) {
    return { status: 415, message: 'This file is not valid UTF-8 JSONL.', download: true };
  }
  return {
    titleTag: 'h1', headerIcon: HEADER_ICON, headerContent: HEADER_CONTENT, content: tableMarkup(documentPath), source: true, download: true,
  };
}

module.exports = { JSONL_CSP, MAX_JSONL_BYTES, readJsonlPreview };
