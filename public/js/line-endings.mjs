const LINE_ENDING = /\r\n|\r|\n/;

function mostFrequent(endings) {
  const counts = new Map();
  for (const ending of endings) counts.set(ending, (counts.get(ending) ?? 0) + 1);
  return [...counts].sort(([, a], [, b]) => b - a)[0]?.[0] ?? '\n';
}

// A textarea turns every line ending into \n. This gives the lines of its text those of the original back, so that
// saving changes only what was edited. If lines were added or removed, those from the first to the last edited one get
// the original's usual ending.
export function restoreLineEndings(original, edited) {
  const before = original.split(LINE_ENDING);
  const endings = original.match(new RegExp(LINE_ENDING, 'g')) ?? [];
  const after = edited.split('\n');
  const usual = mostFrequent(endings);
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  const moved = before.length - after.length;
  return after.map((line, index) => {
    if (index === after.length - 1) return line;
    if (index < start || !moved) return line + (endings[index] ?? usual);
    return line + (index >= after.length - end ? endings[index + moved] : usual);
  }).join('');
}
