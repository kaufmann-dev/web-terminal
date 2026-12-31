'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('saving changes the line endings of edited lines only', async () => {
  const { restoreLineEndings } = await import('../public/js/line-endings.mjs');
  const cases = [
    ['a\nb\n', 'a\nx\nb\n', 'a\nx\nb\n'],
    ['a\r\nb\r\n', 'a\nb\n', 'a\r\nb\r\n'],
    ['a\r\nb\r\n', 'a\nx\ny\nb\n', 'a\r\nx\r\ny\r\nb\r\n'],
    ['a\r\nb\r\nc\r\n', 'a\nc\n', 'a\r\nc\r\n'],
    ['a\nb\r\nc\r\nd\n', 'a\nx\nc\nd\n', 'a\nx\r\nc\r\nd\n'],
    ['a\rb\r', 'a\nb\n', 'a\rb\r'],
    ['a\r\nb', 'a\nb\nc', 'a\r\nb\r\nc'],
    ['a\r\nb\r\n', 'a\nb', 'a\r\nb'],
    ['a\r\na\r\na', 'a\na', 'a\r\na'],
    ['', 'a\nb', 'a\nb'],
    ['a\r\n', '', ''],
    ['', '', ''],
  ];
  for (const [original, edited, expected] of cases) {
    assert.equal(restoreLineEndings(original, edited), expected, JSON.stringify([original, edited]));
  }
});
