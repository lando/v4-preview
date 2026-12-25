export function makeExclusionMatcher<T>(
  rules: readonly T[],
  patternOf: (rule: T) => string,
): (path: string, directory: boolean) => T | undefined;
export function makeExclusionMatcher(
  patterns: readonly string[],
): (path: string, directory: boolean) => string | undefined;
export function makeExclusionMatcher<T>(input: readonly T[], patternOf?: (rule: T) => string) {
  const rules = input.map((rule) => {
    const pattern = patternOf === undefined ? String(rule) : patternOf(rule);
    const normalized = pattern.replace(/^\.?\//u, "");
    const directoryOnly = normalized.endsWith("/");
    const key = directoryOnly ? normalized.slice(0, -1) : normalized;
    const anchored = normalized !== pattern || key.includes("/");
    const glob = anchored || /[*?[{]/u.test(key) ? new Bun.Glob(toBunGlob(key)) : undefined;
    return { rule, key, glob, anchored, directoryOnly };
  });
  return (path: string, directory: boolean): T | undefined => {
    const parts = path.split("/");
    let ancestor = "";
    for (const [index, name] of parts.entries()) {
      ancestor = ancestor === "" ? name : `${ancestor}/${name}`;
      const isDirectory = directory || index < parts.length - 1;
      for (const { rule, key, glob, anchored, directoryOnly } of rules) {
        // A Git worktree stores .git as a pointer file.
        if (directoryOnly && key === ".git" && name === ".git") return rule;
        if (directoryOnly && !isDirectory) continue;
        if (glob?.match(anchored ? ancestor : name) ?? name === key) return rule;
      }
    }
    return undefined;
  };
}

/**
 * Lando owns the exclusion grammar: `*`, `**`, `?`, `[...]` classes, and `{a,b}` groups that
 * hold a comma. Every other character, including a brace group without a comma such as
 * `{1..3}`, an unclosed `[` or `{`, and backslash, is escaped so Bun.Glob matches it literally
 * whatever extglob, range, or escape syntax the bundled Bun adds.
 */
function toBunGlob(key: string): string {
  const classEnds = new Map<number, number>();
  const groups = new Set<number>();
  const groupCommas = new Set<number>();
  const open: { readonly start: number; readonly commas: number[] }[] = [];
  for (let index = 0; index < key.length; index++) {
    const char = key[index];
    if (char === "[") {
      const end = classEnd(key, index);
      if (end !== undefined) {
        classEnds.set(index, end);
        index = end;
      }
    } else if (char === "{") {
      open.push({ start: index, commas: [] });
    } else if (char === "," && open.length > 0) {
      open.at(-1)?.commas.push(index);
    } else if (char === "}") {
      const group = open.pop();
      if (group !== undefined && group.commas.length > 0) {
        groups.add(group.start).add(index);
        for (const comma of group.commas) groupCommas.add(comma);
      }
    }
  }
  let glob = "";
  for (let index = 0; index < key.length; index++) {
    const char = key.charAt(index);
    const end = classEnds.get(index);
    if (end !== undefined) {
      glob += key.slice(index, end + 1).replaceAll("\\", "\\\\");
      index = end;
    } else if (char === "*" || char === "?" || groups.has(index) || groupCommas.has(index)) {
      glob += char;
    } else {
      glob += /[\x21-\x2e\x3a-\x40\x5b-\x60\x7b-\x7e ]/u.test(char) ? `\\${char}` : char;
    }
  }
  return glob;
}

function classEnd(key: string, start: number): number | undefined {
  let index = start + 1;
  if (key[index] === "!" || key[index] === "^") index++;
  // A `]` right after the opening bracket or negation is a member, not the end.
  if (key[index] === "]") index++;
  const end = key.indexOf("]", index);
  return end === -1 ? undefined : end;
}
