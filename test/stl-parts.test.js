'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const load = () => import('../public/js/stl-parts.mjs');

// A strip of connected triangles along X.
function strip(count, { x = 0, y = 0, z = 0 } = {}) {
  const corner = (index) => [x + index, y + (index % 2), z];
  return Array.from({ length: count }, (_, index) => [corner(index), corner(index + 1), corner(index + 2)].flat());
}
const pack = (triangles) => Float32Array.from(triangles.flat());
const trianglesOf = (positions, { start, count }) => Array.from({ length: count }, (_, index) => (
  [...positions.subarray((start + index) * 9, (start + index + 1) * 9)]));
const sorted = (triangles) => triangles.map(String).sort();

test('joined models become parts, largest first, without moving a triangle', async () => {
  const { splitParts } = await load();
  const [a, b, c] = [strip(3), strip(8, { z: 5 }), strip(5, { z: 9 })];
  const positions = pack([...a, ...b, ...c]);
  const before = positions.slice();
  const parts = splitParts(positions);
  assert.deepEqual(parts.map(({ start, count }) => [start, count]), [[3, 8], [11, 5], [0, 3]]);
  assert.deepEqual(positions, before);
  assert.deepEqual(parts[0].center, [4.5, 0.5, 5]);
  assert.equal(parts[0].radius, Math.hypot(9, 1) / 2);
});

test('the triangles of interleaved parts are brought together', async () => {
  const { splitParts } = await load();
  const [a, b] = [strip(50), strip(40, { z: 5 })];
  const mixed = a.flatMap((triangle, index) => (b[index] ? [b[index], triangle] : [triangle]));
  const positions = pack(mixed);
  const parts = splitParts(positions);
  assert.deepEqual(parts.map(({ count }) => count), [50, 40]);
  assert.deepEqual(sorted(trianglesOf(positions, parts[0])), sorted(a));
  assert.deepEqual(sorted(trianglesOf(positions, parts[1])), sorted(b));
});

test('a small piece inside a part belongs to it, but one of another file does not', async () => {
  const { splitParts } = await load();
  const [large, small] = [strip(1000), strip(2, { x: 500.5, y: 0.1 }).map((triangle) => triangle.map((value, index) => (index % 3 === 1 ? value / 2 : value)))];
  assert.equal(splitParts(pack([...large.slice(0, 500), ...small, ...large.slice(500)])).length, 1);
  assert.deepEqual(splitParts(pack([...large, ...small])).map(({ count }) => count), [1000, 2]);
});

test('crumbs share the last part, and unconnected triangles are one model', async () => {
  const { splitParts } = await load();
  const many = Array.from({ length: 60 }, (_, index) => strip(70 - index, { z: index })).flat();
  const parts = splitParts(pack(many));
  assert.equal(parts.length, 40);
  assert.equal(parts.reduce((sum, { count }) => sum + count, 0), many.length);
  assert.ok(parts.at(-1).count > parts.at(-2).count);
  const loose = Array.from({ length: 300 }, (_, index) => strip(1, { z: index })).flat();
  assert.deepEqual(splitParts(pack(loose)), [{ start: 0, count: 300 }]);
});

test('a part that is most of the model stays gray, and the others differ in color', async () => {
  const three = await import('three');
  const { partColors } = await import('../public/js/model-view.mjs');
  const colorsOf = (counts) => partColors(three, counts.map((count) => ({ count }))).map((color) => color.getHexString());
  assert.deepEqual(colorsOf([5]), ['aeb6b8']);
  assert.deepEqual(colorsOf([80, 10, 10]).slice(0, 2), ['aeb6b8', '4c9be8']);
  const teeth = colorsOf(Array(24).fill(1));
  assert.equal(new Set(teeth).size, 24);
  assert.ok(!teeth.includes('aeb6b8'));
});
