export const contentLines = (text: string): readonly string[] => {
  const lines = text.split(/\r?\n/u);
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
};

/** Drop what both sequences start and end with. */
const differing = (before: readonly string[], after: readonly string[]) => {
  const shared = Math.min(before.length, after.length);
  let start = 0;
  while (start < shared && before[start] === after[start]) start++;
  let end = 0;
  while (end < shared - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return {
    before: before.slice(start, before.length - end),
    after: after.slice(start, after.length - end),
  };
};

/**
 * The lines a single insertion added to `before`. A line the insertion extended contributes only its new
 * characters, because the rest of it is the user's and can hold a credential.
 */
export const insertedLines = (before: string, after: string): readonly string[] => {
  const lines = differing(contentLines(before), contentLines(after));
  if (lines.before.length === 0) return lines.after;
  const characters = differing([...lines.before.join("\n")], [...lines.after.join("\n")]);
  return contentLines(characters.after.join("").replace(/^[,\s]+/u, ""));
};
