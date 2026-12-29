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
    sortEntries,
  } = await import('../public/js/folder-browser.mjs');
  const { fileContentUrl, fileKind, fileOpenUrl, filePathFromUrl, filePreviewType } = await import('../public/js/workspace-file-urls.mjs');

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

  const entries = ['api', 'Web-App', '.cargo', 'webhooks'].map((name) => ({ name }));
  assert.deepEqual(filterEntries(entries, ''), entries);
  assert.deepEqual(filterEntries(entries, '  WEB '), [entries[1], entries[3]]);
  assert.deepEqual(filterEntries(entries, 'missing'), []);
  assert.equal(isHidden({ name: '.env' }), true);
  assert.equal(isHidden({ name: 'a.env' }), false);

  assert.equal(fileContentUrl('/code/a b/é&#?.txt'), '/api/files/content/code/a%20b/%C3%A9%26%23%3F.txt');
  assert.equal(fileContentUrl('/code/a.zip', { download: true }), '/api/files/content/code/a.zip?download=1');
  assert.equal(fileContentUrl('/tmp/a.txt'), '/api/files/content/tmp/a.txt');
  assert.equal(fileOpenUrl('/code/a b/é&#?.MD'), '/api/files/content/code/a%20b/%C3%A9%26%23%3F.MD?view=markdown');
  assert.equal(fileOpenUrl('/code/notes.markdown'), '/api/files/content/code/notes.markdown?view=markdown');
  assert.equal(fileOpenUrl('/code/notes.md.txt'), fileContentUrl('/code/notes.md.txt'));
  assert.equal(fileOpenUrl('/code/budget.jsonl'), '/api/files/content/code/budget.jsonl?view=jsonl');
  assert.equal(fileOpenUrl('/code/budget.jsonl.txt'), fileContentUrl('/code/budget.jsonl.txt'));
  assert.equal(fileOpenUrl('/code/page.html'), '/api/files/content/code/page.html?view=html');
  assert.deepEqual(['a.md', 'a.Markdown', 'a.JSONL', 'a.HTM', 'a.json', 'md', 'a.jsonl.txt', 'a.stl'].map(filePreviewType),
    ['markdown', 'markdown', 'jsonl', 'html', null, null, null, null]);
  assert.deepEqual(['/a/b.PNG', 'b.svg', 'b.mov', 'b.opus', 'b.pdf', 'b.md', 'b.html', 'b.jsonl', 'b.stl', 'b.STL', 'b.txt', '/a.png/b', '/a/.png'].map(fileKind),
    ['image', 'image', 'video', 'audio', 'pdf', 'markdown', 'html', 'jsonl', 'model', 'model', null, null, null]);

  const origin = 'https://terminal.example';
  assert.equal(filePathFromUrl(`${origin}${fileOpenUrl('/code/a b/é&#?.MD')}#md-top`, origin), '/code/a b/é&#?.MD');
  for (const link of [
    `${origin}${fileContentUrl('/code/a.zip', { download: true })}`,
    `${origin}/api/files/content/`,
    `${origin}/api/files/content/%E0`,
    `${origin}/terminal`,
    'https://other.example/api/files/content/code/a.png',
    'not a link',
  ]) assert.equal(filePathFromUrl(link, origin), null, link);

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
  assert.deepEqual(sortEntries(timed).map((file) => file.name), ['a.js', 'b.js', 'c.js']);
  assert.deepEqual(sortEntries(timed, 'modified').map((file) => file.name), ['c.js', 'a.js', 'b.js']);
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

test('both folder dialogs show the same browser, with a single path bar', async () => {
  const view = fs.readFileSync(path.join(projectRoot, 'views', 'terminal.html'), 'utf8');
  const part = (start, end) => view.slice(view.indexOf(start), view.indexOf(end, view.indexOf(start)));
  const template = part('<template id="folder-browser"', '</template>');
  const files = part('<dialog id="upload-dialog"', '</dialog>');
  const chooser = part('<dialog id="folder-dialog"', '</dialog>');
  // The module finds its parts by these classes.
  for (const name of ['location', 'breadcrumbs', 'edit-path', 'path-editor', 'toggle-sort', 'toggle-hidden', 'download-folder', 'list']) {
    assert.match(template, new RegExp(`class="(?:[^"]* )?files-${name}(?: [^"]*)?"`), name);
  }
  // The current-folder download is the toolbar's last control, above the rows' download column.
  const tools = template.slice(template.indexOf('class="files-tools"'), template.indexOf('class="files-list"'));
  const order = ['type="search"', 'files-toggle-sort', 'files-toggle-hidden', 'class="divider"', 'files-download-folder'].map((name) => tools.indexOf(name));
  assert.ok(order[0] > 0);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(tools, /files-toggle-sort" type="button" aria-pressed="false"[\s\S]*#icon-arrow-down-a-z[\s\S]*#icon-clock-arrow-down/);
  assert.match(tools, /files-download-folder" aria-disabled="true"/);
  assert.match(template, /<div class="files-path-editor" hidden>\s*<input [^>]*enterkeyhint="go"/);
  assert.doesNotMatch(template.slice(template.indexOf('>') + 1), / id="/, 'a template that is used twice has no ids');

  for (const dialog of [files, chooser]) {
    assert.match(dialog, /class="app-dialog files-dialog"/);
    assert.doesNotMatch(dialog, /files-(?:location|tools|list)/);
  }
  assert.ok(files.indexOf('id="upload-browser"') < files.indexOf('id="upload-choose"'));
  assert.match(files, /<h2 id="upload-title">Files<\/h2>/);
  assert.match(files, /<button id="upload-submit" class="button button-primary"/);
  assert.match(chooser, /<h2 id="folder-title">New session<\/h2>/);
  assert.match(chooser, /<button id="folder-open" class="button button-primary /);
  assert.match(view, /<button id="upload-open"[^>]* disabled>[\s\S]*?<span>Files<\/span>\s*<span id="upload-progress"[^>]* hidden><\/span>\s*<\/button>/);
  assert.match(view, /id="create-session-btn"[\s\S]*?<\/button>\s*<button id="choose-folder-btn"[^>]*aria-label="New session in another folder"/);
});

test('paths in the home folder are shortened', async () => {
  const { shortPath } = await import('../public/js/session-folder.mjs');
  assert.deepEqual(['/code', '/code/projects/a', '/codec', '/', '/tmp'].map((value) => shortPath(value, '/code')),
    ['~', '~/projects/a', '/codec', '/', '/tmp']);
  assert.equal(shortPath('/code', null), '/code');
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
      'app-dialog-actions', 'dialog-close', 'button-primary', 'dashed-panel']) {
      assert.match(dialog, new RegExp(`class="[^"]*\\b${part}\\b`), `${id} uses ${part}`);
    }
    const footer = dialog.slice(dialog.indexOf('app-dialog-footer'));
    assert.match(footer, /class="button button-primary"/, `${id} keeps its primary action in the footer`);
  }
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
