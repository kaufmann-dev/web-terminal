const HEADER_BYTES = 84;
const TRIANGLE_BYTES = 50;
const TEXT_PIECE_BYTES = 4 * 1024 * 1024;

const failure = (code) => Object.assign(new Error(`The STL file is ${code}.`), { code });

// Every triangle is read behind the place where its corners are written, so the file's own buffer can hold the result.
// The stored normals are left out: they are often wrong, and the view derives them from the corners.
function readBinary(buffer, triangles) {
  const file = new DataView(buffer);
  const positions = new Float32Array(buffer, 0, triangles * 9);
  for (let triangle = 0, to = 0; triangle < triangles; triangle += 1) {
    const from = HEADER_BYTES + triangle * TRIANGLE_BYTES + 12;
    for (let offset = 0; offset < 36; offset += 4, to += 1) positions[to] = file.getFloat32(from + offset, true);
  }
  return positions;
}

// The text of a corner is at least as long as its three numbers in binary, so this also fits in the file's own buffer.
function readText(buffer, pieceBytes) {
  const bytes = new Uint8Array(buffer);
  const numbers = new Float32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
  const decoder = new TextDecoder();
  let count = 0;
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + pieceBytes, bytes.length);
    if (end < bytes.length) {
      const isLineBreak = (index) => bytes[index] === 10 || bytes[index] === 13;
      let cut = end;
      while (cut > start && !isLineBreak(cut - 1)) cut -= 1;
      if (cut === start) {
        cut = end;
        while (cut < bytes.length && !isLineBreak(cut)) cut += 1;
      }
      end = cut;
    }
    const text = decoder.decode(bytes.subarray(start, end));
    for (const [, x, y, z] of text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi)) {
      numbers[count] = Number(x);
      numbers[count + 1] = Number(y);
      numbers[count + 2] = Number(z);
      count += 3;
    }
    start = end;
  }
  if (count % 9) throw failure('damaged');
  return numbers.subarray(0, count);
}

// Moves the model to the middle of its bounding box, which also keeps the precision of far-off coordinates.
function centerModel(positions) {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  const isFinite = (start) => {
    for (let index = start; index < start + 9; index += 1) if (!Number.isFinite(positions[index])) return false;
    return true;
  };
  for (let start = 0; start < positions.length; start += 9) {
    if (!isFinite(start)) {
      positions.fill(NaN, start, start + 9);
      continue;
    }
    for (let index = start; index < start + 9; index += 1) {
      const axis = (index - start) % 3;
      const value = positions[index];
      if (value < low[axis]) low[axis] = value;
      if (value > high[axis]) high[axis] = value;
    }
  }
  const center = low.map((value, axis) => (value + high[axis]) / 2);
  let squared = 0;
  for (let index = 0; index < positions.length; index += 3) {
    if (Number.isNaN(positions[index])) {
      positions.fill(0, index, index + 3);
      continue;
    }
    const x = positions[index] - center[0];
    const y = positions[index + 1] - center[1];
    const z = positions[index + 2] - center[2];
    positions[index] = x;
    positions[index + 1] = y;
    positions[index + 2] = z;
    squared = Math.max(squared, x * x + y * y + z * z);
  }
  return { center, radius: Math.sqrt(squared) };
}

// Reads a binary or text STL file into the corners of its triangles, three numbers each, and overwrites the buffer with
// them. Throws an error whose code is 'damaged' or 'empty'.
export function readStl(buffer, { pieceBytes = TEXT_PIECE_BYTES } = {}) {
  const size = buffer.byteLength;
  const triangles = size >= HEADER_BYTES ? new DataView(buffer).getUint32(80, true) : 0;
  const expected = HEADER_BYTES + triangles * TRIANGLE_BYTES;
  // Many binary files start with "solid" too, but only they have zero bytes in the header or the count behind it.
  const start = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(size, HEADER_BYTES)));
  const isText = size !== expected && /^\s*solid/i.test(start) && !start.includes('\0');
  if (!isText && size < expected) throw failure('damaged');
  const positions = isText ? readText(buffer, pieceBytes) : readBinary(buffer, triangles);
  const { center, radius } = centerModel(positions);
  if (!(radius > 0)) throw failure('empty');
  return { positions, triangles: positions.length / 9, center, radius };
}
