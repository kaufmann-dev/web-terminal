// More parts than this could not be told apart, so the smallest share one.
const MAX_PARTS = 40;
// Pieces with a smaller share of all triangles are crumbs, which share a part too.
const CRUMB_SHARE = 0.0002;
// A piece with a smaller share of the triangles of another one can belong to it, like a cavity in a bone.
const FRAGMENT_SHARE = 0.005;
// A file with more pieces has triangles that do not share their corners, so its parts cannot be found.
const MAX_PIECES = 100_000;

// Gives each triangle the number of the first triangle that it is connected to through shared corners.
function connect(positions) {
  const corners = positions.length / 3;
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  const roots = new Int32Array(corners / 3).map((_, triangle) => triangle);
  const rootOf = (triangle) => {
    let root = triangle;
    while (roots[root] !== root) {
      roots[root] = roots[roots[root]];
      root = roots[root];
    }
    return root;
  };
  // A hash table of the corners seen so far, at most four fifths full.
  const slots = 2 ** Math.ceil(Math.log2(corners * 1.25));
  const table = new Int32Array(slots).fill(-1);
  for (let corner = 0; corner < corners; corner += 1) {
    const [x, y, z] = [bits[corner * 3], bits[corner * 3 + 1], bits[corner * 3 + 2]];
    let hash = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    hash = Math.imul(hash ^ (hash >>> 15), 0x85ebca6b);
    let slot = (hash ^ (hash >>> 13)) & (slots - 1);
    let same = table[slot];
    while (same >= 0 && (bits[same * 3] !== x || bits[same * 3 + 1] !== y || bits[same * 3 + 2] !== z)) {
      slot = (slot + 1) & (slots - 1);
      same = table[slot];
    }
    if (same < 0) {
      table[slot] = corner;
      continue;
    }
    const a = rootOf(Math.floor(same / 3));
    const b = rootOf(Math.floor(corner / 3));
    roots[Math.max(a, b)] = Math.min(a, b);
  }
  for (let triangle = 0; triangle < roots.length; triangle += 1) roots[triangle] = rootOf(triangle);
  return roots;
}

// The connected pieces, and the number of the piece of each triangle.
function findPieces(positions) {
  const pieceOf = connect(positions);
  const pieces = [];
  for (let triangle = 0; triangle < pieceOf.length; triangle += 1) {
    const root = pieceOf[triangle];
    if (root === triangle) {
      if (pieces.length === MAX_PIECES) return null;
      pieces.push({ count: 0, first: triangle, low: [Infinity, Infinity, Infinity], high: [-Infinity, -Infinity, -Infinity] });
      pieceOf[triangle] = pieces.length - 1;
    } else {
      // The root comes first, so it already has the number of its piece.
      pieceOf[triangle] = pieceOf[root];
    }
    const piece = pieces[pieceOf[triangle]];
    piece.count += 1;
    piece.last = triangle;
    for (let index = triangle * 9; index < triangle * 9 + 9; index += 1) {
      const axis = index % 3;
      if (positions[index] < piece.low[axis]) piece.low[axis] = positions[index];
      if (positions[index] > piece.high[axis]) piece.high[axis] = positions[index];
    }
  }
  return { pieces, pieceOf };
}

// Files that were joined follow one another, so a piece of another file is never among the triangles of a part.
const encloses = (part, piece) => piece.count < part.count * FRAGMENT_SHARE && piece.first > part.first && piece.last < part.last
  && piece.low.every((value, axis) => value >= part.low[axis]) && piece.high.every((value, axis) => value <= part.high[axis]);

function groupPieces(pieces, triangles) {
  const parts = [];
  let rest = null;
  for (const piece of pieces.toSorted((a, b) => b.count - a.count)) {
    piece.part = parts.find((part) => encloses(part, piece));
    if (piece.part) {
      piece.part.total += piece.count;
    } else if (parts.length < MAX_PARTS - 1 && piece.count >= triangles * CRUMB_SHARE) {
      piece.part = piece;
      piece.total = piece.count;
      parts.push(piece);
    } else {
      rest ??= { total: 0, first: Infinity, low: [...piece.low], high: [...piece.high] };
      piece.part = rest;
      rest.total += piece.count;
      rest.first = Math.min(rest.first, piece.first);
      rest.low = rest.low.map((value, axis) => Math.min(value, piece.low[axis]));
      rest.high = rest.high.map((value, axis) => Math.max(value, piece.high[axis]));
    }
  }
  return rest ? [...parts, rest] : parts;
}

// Finds the parts of a model, which STL files do not name: the pieces that share no corner with others, largest first.
// Reorders the triangles so that those of a part follow one another from `start`.
export function splitParts(positions) {
  const triangles = positions.length / 9;
  const found = findPieces(positions);
  const parts = found && groupPieces(found.pieces, triangles);
  // Mostly crumbs are no parts either. Only their part has no triangles of its own.
  if (!parts || parts.length === 1 || (!parts.at(-1).count && parts.at(-1).total > triangles / 2)) {
    return [{ start: 0, count: triangles }];
  }
  let start = 0;
  // In the order of the file, so that joined files need no reordering.
  for (const part of parts.toSorted((a, b) => a.first - b.first)) {
    part.start = start;
    part.next = start;
    start += part.total;
  }
  const targets = found.pieceOf;
  for (let triangle = 0; triangle < triangles; triangle += 1) {
    const { part } = found.pieces[targets[triangle]];
    targets[triangle] = part.next;
    part.next += 1;
  }
  const moved = new Float32Array(9);
  for (let triangle = 0; triangle < triangles; triangle += 1) {
    while (targets[triangle] !== triangle) {
      const target = targets[triangle];
      moved.set(positions.subarray(target * 9, target * 9 + 9));
      positions.copyWithin(target * 9, triangle * 9, triangle * 9 + 9);
      positions.set(moved, triangle * 9);
      targets[triangle] = targets[target];
      targets[target] = target;
    }
  }
  return parts.map(({ start: from, total, low, high }) => ({
    start: from,
    count: total,
    center: low.map((value, axis) => (value + high[axis]) / 2),
    radius: Math.hypot(...low.map((value, axis) => high[axis] - value)) / 2,
  }));
}
