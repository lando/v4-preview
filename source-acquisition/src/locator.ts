export const splitSourceRef = (raw: string): { readonly value: string; readonly ref?: string } => {
  const at = raw.lastIndexOf("@");
  if (at <= 0) return { value: raw };
  const authority = raw.indexOf("://");
  const boundary =
    authority >= 0 ? raw.indexOf("/", authority + 3) : raw.startsWith("git@") ? raw.indexOf(":") : 0;
  if (boundary < 0 || at <= boundary) return { value: raw };
  const ref = raw.slice(at + 1);
  return ref === "" ? { value: raw } : { value: raw.slice(0, at), ref };
};
export const isHttpGitUrl = (url: string): boolean => /^https?:\/\//iu.test(url);
export const httpsOrigin = (source: string): string | undefined => {
  const url = URL.parse(source);
  return url === null || url.protocol !== "https:" ? undefined : url.origin;
};
/** Full ref names a short branch-or-tag name can match; a name both match is left to fetch. */
export const gitRefCandidates = (ref: string): readonly string[] =>
  ref === "HEAD" || ref.startsWith("refs/") ? [ref] : [`refs/tags/${ref}`, `refs/heads/${ref}`];
export const isGitSource = (source: string): boolean =>
  source.startsWith("git@") || source.startsWith("github:") || /^(?:git\+)?(?:https?|ssh):\/\//u.test(source);
export const gitCloneUrl = (source: string): string => {
  if (!source.startsWith("github:")) return source.replace(/^git\+/u, "");
  const [owner, repo] = source.slice("github:".length).split("/");
  return owner === undefined || repo === undefined ? source : `https://github.com/${owner}/${repo}.git`;
};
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
