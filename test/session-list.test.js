'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('session details leave out a folder that is already the label', async () => {
  const { sessionDetails } = await import('../public/js/session-list.mjs');
  assert.equal(sessionDetails({ label: '~', program: 'bash', directory: '~' }), 'bash');
  assert.equal(sessionDetails({ label: 'api', program: 'vim', directory: '~/projects/api' }), 'vim · ~/projects/api');
  assert.equal(sessionDetails({ label: 'shell', program: null, directory: null }), '');
});

test('an animated title counts as unchanged', async () => {
  const { titleText } = await import('../public/js/session-list.mjs');
  assert.equal(titleText('⠋ Fix tests'), titleText('⠙ Fix tests'));
  assert.notEqual(titleText('✳ Fix tests'), titleText('✳ Write docs'));
});
