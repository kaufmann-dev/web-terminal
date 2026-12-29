'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const TRIANGLES = [[0, 0, 0, 4, 0, 0, 0, 2, 0], [0, 0, 0, 4, 0, 0, 0, 0, 6]];
// Both triangles around the middle of their box, which is 2, 1, 3.
const CENTERED = [-2, -1, -3, 2, -1, -3, -2, 1, -3, -2, -1, -3, 2, -1, -3, -2, -1, 3];

function binary(triangles, { header = '', extra = 0, count = triangles.length } = {}) {
  const bytes = Buffer.alloc(84 + 50 * triangles.length + extra);
  bytes.write(header);
  bytes.writeUInt32LE(count, 80);
  triangles.forEach((corners, index) => {
    const start = 84 + 50 * index;
    // Wrong on purpose: stored normals are not used.
    for (let offset = 0; offset < 12; offset += 4) bytes.writeFloatLE(9, start + offset);
    corners.forEach((value, corner) => bytes.writeFloatLE(value, start + 12 + 4 * corner));
  });
  return bytes;
}

const text = (triangles, format = String) => ['solid part', ...triangles.map((corners) => ['facet normal 9 9 9', ' outer loop',
  ...[0, 3, 6].map((start) => `  vertex ${corners.slice(start, start + 3).map(format).join(' ')}`), ' endloop', 'endfacet'].join('\n')),
'endsolid part', ''].join('\n');

async function read(content, options) {
  const { readStl } = await import('../public/js/stl-reader.mjs');
  return readStl(new Uint8Array(Buffer.from(content)).buffer, options);
}

test('a binary file is read into its own buffer and centered', async () => {
  const { readStl } = await import('../public/js/stl-reader.mjs');
  const { buffer } = new Uint8Array(binary(TRIANGLES));
  const model = readStl(buffer);
  assert.equal(model.positions.buffer, buffer);
  assert.deepEqual([...model.positions], CENTERED);
  assert.deepEqual([model.triangles, model.center, model.radius], [2, [2, 1, 3], Math.sqrt(14)]);
});

test('a binary file is recognized despite a text header or extra bytes', async () => {
  for (const options of [{ header: 'solid part' }, { extra: 7 }, { header: 'solid part', extra: 7 }]) {
    assert.deepEqual([...(await read(binary(TRIANGLES, options))).positions], CENTERED, JSON.stringify(options));
  }
});

test('a text file is read in any notation and in pieces of any size', async () => {
  const plain = text(TRIANGLES);
  const variants = [plain, `\uFEFF  ${plain}`, plain.toUpperCase(), plain.replaceAll('\n', '\r\n'), plain.replaceAll('\n', '\r'),
    text(TRIANGLES, (value) => value.toExponential(3)), text(TRIANGLES, (value) => `+${value}.0`)];
  for (const variant of variants) {
    for (const pieceBytes of [1, 10, 64, 1000]) {
      const model = await read(variant, { pieceBytes });
      assert.deepEqual([...model.positions], CENTERED, `${pieceBytes}: ${variant.slice(0, 40)}`);
      assert.equal(model.triangles, 2);
    }
  }
  // The shortest possible corners, whose numbers in binary are as long as the text.
  const dense = `solid\n${'vertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\n'.repeat(50)}`;
  const { positions } = await read(dense, { pieceBytes: 40 });
  assert.equal(positions.length, 450);
  assert.deepEqual([...positions.slice(-9)], [-0.5, -0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0]);
});

test('coordinates that are not finite only cost their triangle', async () => {
  const broken = [[NaN, 0, 0, 1, 1, 1, 2, 2, 2], [0, 0, 0, Infinity, 1, 1, 900, 2, 2]];
  const model = await read(binary([...broken, ...TRIANGLES]));
  assert.deepEqual([...model.positions], [...Array(18).fill(0), ...CENTERED]);
  assert.equal(model.radius, Math.sqrt(14));
});

test('damaged and empty files are told apart', async () => {
  const code = (expected) => (error) => error.code === expected;
  const whole = binary(TRIANGLES, { header: 'solid part' });
  await assert.rejects(read(whole.subarray(0, whole.length - 10)), code('damaged'));
  await assert.rejects(read('not a model'), code('damaged'));
  await assert.rejects(read(text(TRIANGLES).replace(/ {2}vertex 4 0 0\n/, '')), code('damaged'));
  await assert.rejects(read(binary([])), code('empty'));
  await assert.rejects(read('solid part\nendsolid part\n'), code('empty'));
  await assert.rejects(read(binary([[1, 1, 1, 1, 1, 1, 1, 1, 1]])), code('empty'));
  await assert.rejects(read(binary([[NaN, 1, 1, 1, 1, 1, 1, 1, 1]])), code('empty'));
});
