/** Edits allowed between two names: one when the shorter has at most four characters, else two. */
const defaultMaxDistance = (left: string, right: string): number =>
  Math.min(left.length, right.length) <= 4 ? 1 : 2;

/**
 * Candidates within `maxDistance` Damerau-Levenshtein edits of `unknownKey`,
 * closest first (ties sort lexically), at most `limit` of them. Without an
 * explicit `maxDistance`, short names allow one edit and longer names two, so
 * a short typo never matches an unrelated short name.
 */
export const closestKeys = (
  unknownKey: string,
  allowedKeys: readonly string[],
  maxDistance?: number,
  limit = 3,
): readonly string[] =>
  allowedKeys
    .filter((key) => key !== unknownKey)
    .map((key) => ({ key, distance: damerauLevenshtein(unknownKey, key) }))
    .filter(({ key, distance }) => distance <= (maxDistance ?? defaultMaxDistance(unknownKey, key)))
    .sort((left, right) => left.distance - right.distance || left.key.localeCompare(right.key))
    .slice(0, limit)
    .map(({ key }) => key);

/** The closest allowed key under the default edit allowance, or undefined. */
export const suggestionForUnknownKey = (
  unknownKey: string,
  allowedKeys: readonly string[],
): string | undefined => {
  const [key] = closestKeys(unknownKey, allowedKeys, undefined, 1);
  return key === undefined ? undefined : `Did you mean "${key}"?`;
};

const damerauLevenshtein = (left: string, right: string): number => {
  const height = left.length + 1;
  const width = right.length + 1;
  const matrix = Array.from({ length: height }, () => Array.from({ length: width }, () => 0));
  for (let row = 0; row < height; row += 1) {
    const line = matrix[row];
    if (line !== undefined) line[0] = row;
  }
  const header = matrix[0];
  if (header !== undefined) {
    for (let column = 0; column < width; column += 1) header[column] = column;
  }
  for (let row = 1; row < height; row += 1) {
    for (let column = 1; column < width; column += 1) {
      const current = matrix[row];
      const previous = matrix[row - 1];
      if (current === undefined || previous === undefined) continue;
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      const deletion = (previous[column] ?? column) + 1;
      const insertion = (current[column - 1] ?? row) + 1;
      const substitution = (previous[column - 1] ?? 0) + cost;
      let best = Math.min(deletion, insertion, substitution);
      if (
        row > 1 &&
        column > 1 &&
        left[row - 1] === right[column - 2] &&
        left[row - 2] === right[column - 1]
      ) {
        const transposed = matrix[row - 2]?.[column - 2];
        if (transposed !== undefined) best = Math.min(best, transposed + 1);
      }
      current[column] = best;
    }
  }
  return matrix[left.length]?.[right.length] ?? Math.max(left.length, right.length);
};
