/** One `.gitignore` file, parsed. Later rules win. */
export type IgnoreRules = readonly {
  readonly matches: RegExp;
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  /** Match against the last path segment instead of the path from the rule file's folder. */
  readonly basename: boolean;
}[];

// Git's wildmatch compares bytes, so patterns and paths are both matched as Latin-1 text.
const asBytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

const literal = (byte: string): string => `\\x${byte.charCodeAt(0).toString(16).padStart(2, "0")}`;

const posixClasses: Readonly<Record<string, string>> = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@[-`{-~",
  space: "\\t-\\r ",
  upper: "A-Z",
  xdigit: "A-Fa-f0-9",
};

/** Translate a bracket expression. Git never matches one that is unterminated or names an unknown class. */
const bracket = (
  glob: string,
  start: number,
): { readonly source: string; readonly end: number } | undefined => {
  let at = start + 1;
  const negated = glob[at] === "!" || glob[at] === "^";
  if (negated) at += 1;
  const members: string[] = [];
  const item = (): string | undefined => {
    if (glob[at] === "\\") at += 1;
    return glob[at];
  };
  for (const first = at; glob[at] !== "]" || at === first; at += 1) {
    const posix = /^\[:([a-z]*):\]/u.exec(glob.slice(at, at + 12));
    if (posix !== null) {
      const range = posixClasses[posix[1] ?? ""];
      if (range === undefined) return undefined;
      members.push(range);
      at += posix[0].length - 1;
      continue;
    }
    const low = item();
    if (low === undefined) return undefined;
    if (glob[at + 1] !== "-" || glob[at + 2] === "]" || glob[at + 2] === undefined) {
      members.push(literal(low));
      continue;
    }
    at += 2;
    const high = item();
    if (high === undefined) return undefined;
    // An inverted range matches its first byte only.
    members.push(low <= high ? `${literal(low)}-${literal(high)}` : literal(low));
  }
  return { source: `(?!\\/)[${negated ? "^" : ""}${members.join("")}]`, end: at };
};

const globSource = (glob: string): string | undefined => {
  let source = "";
  for (let at = 0; at < glob.length; at += 1) {
    const byte = glob.charAt(at);
    if (byte === "*") {
      const first = at;
      while (glob[at + 1] === "*") at += 1;
      // Git compares the literal prefix separately, so the first wildcard also starts a component.
      const starts = glob[first - 1] === "/" || !/[*?[\\]/u.test(glob.slice(0, first));
      const component = at > first && starts && (at + 1 === glob.length || glob[at + 1] === "/");
      if (!component) source += "[^/]*";
      else if (at + 1 === glob.length) source += ".*";
      else {
        source += "(?:.*\\/)?";
        at += 1;
      }
    } else if (byte === "?") source += "[^/]";
    else if (byte === "[") {
      const translated = bracket(glob, at);
      if (translated === undefined) return undefined;
      source += translated.source;
      at = translated.end;
    } else if (byte === "\\") {
      at += 1;
      if (at === glob.length) return undefined;
      source += literal(glob.charAt(at));
    } else source += literal(byte);
  }
  return source;
};

/** Parse `.gitignore` text the way Git does, always case-sensitively. */
export const parseIgnoreRules = (text: string): IgnoreRules =>
  asBytes(text.replace(/^\uFEFF/u, ""))
    .split("\n")
    .flatMap((raw) => {
      const line = (raw.replace(/\r$/u, "").split("\0", 1)[0] ?? "").replace(/(?<!\\)((?:\\\\)*) +$/u, "$1");
      if (line.startsWith("#")) return [];
      const negated = line.startsWith("!");
      let glob = negated ? line.slice(1) : line;
      const directoryOnly = glob.endsWith("/");
      if (directoryOnly) glob = glob.slice(0, -1);
      const basename = !glob.includes("/");
      if (glob.startsWith("/")) glob = glob.slice(1);
      const source = glob === "" ? undefined : globSource(glob);
      return source === undefined
        ? []
        : [{ matches: new RegExp(`^${source}$`, "su"), negated, directoryOnly, basename }];
    });

/**
 * Judge a project-relative POSIX path from the given `.gitignore` files only, keyed by their own
 * project-relative paths. End `path` with `/` for a directory.
 */
export const isIgnoredByRules = (rules: ReadonlyMap<string, IgnoreRules>, path: string): boolean => {
  const segments = path.split("/").filter((segment) => segment !== "");
  const names = segments.map(asBytes);
  const active: { readonly depth: number; readonly file: IgnoreRules }[] = [];
  return segments.some((_, depth) => {
    const file = rules.get([...segments.slice(0, depth), ".gitignore"].join("/"));
    if (file !== undefined) active.unshift({ depth, file });
    const directory = depth < segments.length - 1 || path.endsWith("/");
    for (const layer of active) {
      const relative = names.slice(layer.depth, depth + 1).join("/");
      const rule = layer.file.findLast(
        ({ matches, directoryOnly, basename }) =>
          (directory || !directoryOnly) && matches.test(basename ? (names[depth] ?? "") : relative),
      );
      // The deepest file with a matching rule decides. An excluded parent settles every path below it.
      if (rule !== undefined) return !rule.negated;
    }
    return false;
  });
};
