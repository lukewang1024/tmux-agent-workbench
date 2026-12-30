// Codex may wrap an objective at a terminal row boundary. Preserve whitespace
// within each visible row; only the whitespace lost at a wrap may be skipped.
export function codexGoalMatches(objective, expected) {
  if (typeof objective !== 'string' || typeof expected !== 'string') return false;
  const rows = objective.split('\n');
  if (rows.some((row) => !row)) return false;
  let offset = 0;
  for (let index = 0; index < rows.length; index += 1) {
    if (index) while (offset < expected.length && /\s/u.test(expected[offset])) offset += 1;
    if (!expected.startsWith(rows[index], offset)) return false;
    offset += rows[index].length;
  }
  return offset === expected.length;
}
