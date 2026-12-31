/** Full ref names a short branch-or-tag name can match; a name both match is left to fetch. */
export const gitRefCandidates = (ref: string): readonly string[] =>
  ref === "HEAD" || ref.startsWith("refs/") ? [ref] : [`refs/tags/${ref}`, `refs/heads/${ref}`];

const INVALID_REF_PATTERNS = [
  /^$/u,
  /^@$/u,
  /^[+/-]/u,
  /[\p{Cc}\s~^:?*[\\]/u,
  /\.\./u,
  /\/\//u,
  /@\{/u,
  /[/.]$/u,
  /(?:^|\/)\./u,
  /\.lock(?:\/|$)/u,
] as const;

export const isLiteralGitRef = (ref: string): boolean =>
  !INVALID_REF_PATTERNS.some((pattern) => pattern.test(ref));

/** Whether a branch, tag or remote name from an untrusted repository can stand unquoted in a printed command. */
export const isPlainRefName = (name: string): boolean =>
  name !== "HEAD" && /^[A-Za-z0-9._/-]+$/u.test(name) && isLiteralGitRef(name);
