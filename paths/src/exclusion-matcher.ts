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
    const glob = anchored || /[*?[{]/u.test(key) ? new Bun.Glob(key) : undefined;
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
