'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const projectRoot = path.join(__dirname, '..');

test('files dialog helpers format sizes, dates, breadcrumbs, parents, filters, and file links', async () => {
  const {
    breadcrumbSegments,
    filterEntries,
    folderArchiveUrl,
    folderName,
    formatBytes,
    isHidden,
    formatModified,
    parentDirectory,
    sortFiles,
  } = await import('../public/js/file-explorer.mjs');
  const { fileContentUrl, fileOpenUrl, filePreviewType } = await import('../public/js/workspace-file-urls.mjs');

  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(12.4 * 1024 * 1024), '12.4 MiB');
  assert.equal(formatBytes(250 * 1024 * 1024), '250 MiB');

  assert.deepEqual(breadcrumbSegments('/'), [{ label: '/', path: '/' }]);
  assert.deepEqual(breadcrumbSegments('/code/.cargo/registry'), [
    { label: '/', path: '/' },
    { label: 'code', path: '/code' },
    { label: '.cargo', path: '/code/.cargo' },
    { label: 'registry', path: '/code/.cargo/registry' },
  ]);
  assert.deepEqual(breadcrumbSegments('/tmp').map((segment) => segment.path), ['/', '/tmp']);

  assert.equal(parentDirectory('/'), null);
  assert.equal(parentDirectory(''), null);
  assert.equal(parentDirectory('/code'), '/');
  assert.equal(parentDirectory('/code/project'), '/code');
  assert.equal(parentDirectory('/code/.cargo/registry'), '/code/.cargo');

  const names = ['api', 'Web-App', '.cargo', 'webhooks'];
  assert.deepEqual(filterEntries(names, ''), names);
  assert.deepEqual(filterEntries(names, '  WEB '), ['Web-App', 'webhooks']);
  assert.deepEqual(filterEntries(names, 'missing'), []);
  assert.deepEqual(names.filter(isHidden), ['.cargo']);
  assert.equal(isHidden({ name: '.env' }), true);
  assert.equal(isHidden({ name: 'a.env' }), false);
  const files = [{ name: 'README.md' }, { name: 'web.config' }];
  assert.deepEqual(filterEntries(files, 'web'), [files[1]]);

  assert.equal(fileContentUrl('/code/a b/é&#?.txt'), '/api/files/content/code/a%20b/%C3%A9%26%23%3F.txt');
  assert.equal(fileContentUrl('/code/a.zip', { download: true }), '/api/files/content/code/a.zip?download=1');
  assert.equal(fileContentUrl('/tmp/a.txt'), '/api/files/content/tmp/a.txt');
  assert.equal(fileOpenUrl('/code/a b/é&#?.MD'), '/api/files/content/code/a%20b/%C3%A9%26%23%3F.MD?view=markdown');
  assert.equal(fileOpenUrl('/code/notes.markdown'), '/api/files/content/code/notes.markdown?view=markdown');
  assert.equal(fileOpenUrl('/code/notes.md.txt'), fileContentUrl('/code/notes.md.txt'));
  assert.equal(fileOpenUrl('/code/budget.jsonl'), '/api/files/content/code/budget.jsonl?view=jsonl');
  assert.equal(fileOpenUrl('/code/budget.jsonl.txt'), fileContentUrl('/code/budget.jsonl.txt'));
  assert.deepEqual(['a.md', 'a.Markdown', 'a.JSONL', 'a.json', 'md', 'a.jsonl.txt'].map(filePreviewType),
    ['markdown', 'markdown', 'jsonl', null, null, null]);
  assert.equal(fileOpenUrl('/code/page.html'), fileContentUrl('/code/page.html'));

  assert.equal(folderName('/code/scratchpads/clothes/images'), 'images');
  assert.equal(folderName('/code'), 'code');
  assert.equal(folderName('/'), 'root');
  assert.equal(folderArchiveUrl('/code/a b/é&'), '/api/files/archive?path=%2Fcode%2Fa+b%2F%C3%A9%26');
  assert.equal(folderArchiveUrl('/code/.git', { includeHidden: true }), '/api/files/archive?path=%2Fcode%2F.git&hidden=1');

  const timed = [
    { name: 'b.js', modified: 200 },
    { name: 'c.js', modified: 300 },
    { name: 'a.js', modified: 200 },
  ];
  assert.deepEqual(sortFiles(timed).map((file) => file.name), ['a.js', 'b.js', 'c.js']);
  assert.deepEqual(sortFiles(timed, 'modified').map((file) => file.name), ['c.js', 'a.js', 'b.js']);
  assert.deepEqual(timed.map((file) => file.name), ['b.js', 'c.js', 'a.js']);

  const now = new Date(2026, 9, 1, 15, 0).getTime();
  assert.match(formatModified(new Date(2026, 9, 1, 8, 5).getTime(), now, 'en-US'), /^8:05\sAM$/);
  assert.equal(formatModified(new Date(2026, 9, 1, 8, 5).getTime(), now, 'de-AT'), '08:05');
  assert.equal(formatModified(new Date(2026, 2, 5).getTime(), now, 'en-US'), 'Mar 5');
  assert.equal(formatModified(new Date(2024, 11, 31).getTime(), now, 'en-US'), 'Dec 31, 2024');
});

test('upload summaries describe the selection, progress, and results', async () => {
  const { selectionSummary, uploadableItems } = await import('../public/js/file-explorer.mjs');
  const item = (status, size = 1024 * 1024) => ({ status, file: { size } });

  assert.equal(selectionSummary([], '/code', false, 100 * 1024 * 1024), 'No files selected · up to 100 MiB each');
  assert.equal(selectionSummary([], '/code', false, 2 * 1024 ** 3), 'No files selected · up to 2.0 GiB each');
  assert.equal(selectionSummary([item('pending')], '/code/project'), '1 file · 1.0 MiB → /code/project');
  assert.equal(selectionSummary([item('pending'), item('pending')], null), '2 files · 2.0 MiB');
  assert.equal(
    selectionSummary([item('saved'), item('uploading'), item('pending')], '/code', true),
    '1 of 3 saved. Uploading…',
  );
  assert.equal(
    selectionSummary([item('saved'), item('error'), item('cancelled')], '/code'),
    '1 of 3 saved. 1 failed. 1 cancelled.',
  );

  const tooLarge = { ...item('error'), tooLarge: true };
  const retryable = item('error');
  assert.deepEqual(uploadableItems([item('saved'), tooLarge, retryable]), [retryable]);
});

test('files dialog markup puts the folder listing first and keeps a single path bar', () => {
  const view = fs.readFileSync(path.join(projectRoot, 'views', 'terminal.html'), 'utf8');
  const dialog = view.slice(view.indexOf('<dialog id="upload-dialog"'), view.indexOf('</dialog>'));
  for (const id of [
    'upload-error', 'upload-choose', 'upload-files', 'upload-file-list', 'upload-path-form',
    'upload-destination-fields', 'upload-location', 'upload-breadcrumbs', 'upload-edit-path',
    'upload-path-editor', 'upload-toggle-sort', 'upload-toggle-hidden', 'upload-download-folder', 'upload-directory', 'upload-folder-filter', 'upload-folders',
    'upload-summary', 'upload-cancel', 'upload-submit',
  ]) {
    assert.match(dialog, new RegExp(`id="${id}"`), id);
  }
  assert.ok(dialog.indexOf('id="upload-folders"') < dialog.indexOf('id="upload-choose"'));
  // The current-folder download is the location bar's last control, above the rows' download column.
  const location = dialog.slice(dialog.indexOf('id="upload-location"'), dialog.indexOf('id="upload-path-editor"'));
  assert.ok(location.indexOf('id="upload-toggle-sort"') < location.indexOf('id="upload-toggle-hidden"'));
  assert.ok(location.indexOf('id="upload-edit-path"') < location.indexOf('id="upload-download-folder"'));
  assert.match(location, /<button id="upload-toggle-sort" class="icon-button upload-toggle-sort" type="button" aria-pressed="false"[\s\S]*#icon-arrow-down-a-z[\s\S]*#icon-clock-arrow-down/);
  assert.match(location, /<a id="upload-download-folder" class="icon-button files-download" aria-disabled="true"/);
  assert.match(dialog, /<h2 id="upload-title">Files<\/h2>/);
  assert.match(view, /<button id="upload-open" class="sidebar-action" type="button" aria-label="Files" title="Files" disabled>\s*<svg [^>]*><use href="#icon-folder"><\/use><\/svg>\s*<span id="upload-progress" hidden><\/span>\s*<\/button>/);
  assert.match(dialog, /<div id="upload-path-editor" class="upload-path-row" hidden>/);
  assert.match(dialog, /id="upload-directory"[^>]*enterkeyhint="go"/);
  assert.match(dialog, /<button id="upload-submit" class="btn-dialog-primary"/);
});

test('files and job dialogs share one dialog structure and component set', () => {
  const view = fs.readFileSync(path.join(projectRoot, 'views', 'terminal.html'), 'utf8');
  const dialogMarkup = (id) => {
    const start = view.indexOf(`<dialog id="${id}"`);
    return view.slice(start, view.indexOf('</dialog>', start));
  };
  for (const id of ['upload-dialog', 'jobs-dialog']) {
    const dialog = dialogMarkup(id);
    assert.match(dialog, new RegExp(`^<dialog id="${id}" class="app-dialog `), id);
    for (const part of ['app-dialog-header', 'app-dialog-body', 'app-dialog-error', 'app-dialog-footer',
      'app-dialog-status', 'app-dialog-actions', 'app-dialog-label', 'app-list', 'btn-dialog-primary', 'dashed-panel']) {
      assert.match(dialog, new RegExp(`class="[^"]*\\b${part}\\b`), `${id} uses ${part}`);
    }
    const footer = dialog.slice(dialog.indexOf('app-dialog-footer'));
    assert.match(footer, /class="btn-dialog-primary"/, `${id} keeps its primary action in the footer`);
    assert.doesNotMatch(dialog, /class="[^"]*\bupload-(?:dialog-|footer|section|error|button)/, id);
  }
  const stylesheet = fs.readFileSync(path.join(projectRoot, 'public', 'css', 'style.css'), 'utf8');
  assert.doesNotMatch(stylesheet, /\.(?:jobs-status|jobs-hint|upload-section-label|upload-footer-actions|sidebar-uploads)\b/);
});

test('upload file rows use the shared status badge vocabulary', async () => {
  const { describeUploadStatus } = await import('../public/js/file-explorer.mjs');
  const file = { size: 200 };
  assert.equal(describeUploadStatus({ status: 'pending', file }), null);
  assert.deepEqual(describeUploadStatus({ status: 'uploading', loaded: 50, file }), { label: 'Uploading 25%', tone: 'running' });
  assert.deepEqual(describeUploadStatus({ status: 'uploading', loaded: 200, file }), { label: 'Saving', tone: 'running' });
  assert.deepEqual(describeUploadStatus({ status: 'saved', file }), { label: 'Saved', tone: 'success' });
  assert.deepEqual(describeUploadStatus({ status: 'error', file }), { label: 'Failed', tone: 'error' });
  assert.deepEqual(describeUploadStatus({ status: 'error', tooLarge: true, file }), { label: 'Too large', tone: 'error' });
  assert.deepEqual(describeUploadStatus({ status: 'cancelled', file }), { label: 'Cancelled', tone: 'idle' });
});
