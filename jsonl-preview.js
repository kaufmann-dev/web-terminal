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

// The sandbox blocks form submission, so the column dialog has no form.
function tableMarkup(documentPath) {
  return `<div id="jsonl" class="jsonl" data-content-url="${escapeHtml(fileContentUrl(documentPath))}" data-max-bytes="${MAX_JSONL_BYTES}">
      <div class="jsonl-toolbar">
        <div class="jsonl-find">
          <input id="jsonl-search" type="search" placeholder="Search all columns" aria-label="Search all columns" autocomplete="off" autocapitalize="none" spellcheck="false">
          <span id="jsonl-count" class="jsonl-count" role="status"></span>
          <button id="jsonl-clear" type="button" hidden>Clear</button>
        </div>
        <div class="jsonl-actions">
          <button id="jsonl-undo" type="button" disabled>Undo</button>
          <button id="jsonl-add-row" type="button" disabled>Add row</button>
          <button id="jsonl-delete-row" type="button" disabled>Delete row</button>
          <button id="jsonl-add-column" type="button" disabled>Add column</button>
          <button id="jsonl-rename-column" type="button" disabled>Rename column</button>
          <button id="jsonl-delete-column" type="button" disabled>Delete column</button>
        </div>
        <div class="jsonl-save">
          <span id="jsonl-status" role="status"></span>
          <button id="jsonl-retry" type="button" hidden>Retry</button>
        </div>
      </div>
      <div id="jsonl-alert" class="jsonl-notice" role="alert" hidden>
        <p id="jsonl-alert-text"></p>
        <button id="jsonl-reload" type="button"></button>
      </div>
      <p id="jsonl-notice" class="jsonl-notice" hidden></p>
      <div id="jsonl-scroll" class="jsonl-scroll">
        <table id="jsonl-grid" role="grid" aria-label="Rows" hidden>
          <thead></thead>
          <tbody></tbody>
        </table>
        <p id="jsonl-empty" class="jsonl-empty">Loading…</p>
        <button id="jsonl-more" class="jsonl-more" type="button" hidden>Show more</button>
      </div>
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
  return { content: tableMarkup(documentPath), source: true, download: true };
}

module.exports = { JSONL_CSP, MAX_JSONL_BYTES, readJsonlPreview };
