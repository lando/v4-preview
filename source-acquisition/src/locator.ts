import { isLiteralGitRef } from "@lando/git/ref";
import { BuildGitSource } from "@lando/sdk/schema";
import { Schema } from "effect";

export { isLiteralGitRef };

const scpPrefix = /^[\w.~][\w.~-]*@(?:\[[^\]]+\]|[^:/@]+):/u;

export const splitSourceRef = (raw: string): { readonly value: string; readonly ref?: string } => {
  const at = raw.lastIndexOf("@");
  if (at <= 0) return { value: raw };
  const authority = raw.indexOf("://");
  const boundary = authority >= 0 ? raw.indexOf("/", authority + 3) : (scpPrefix.exec(raw)?.[0].length ?? 0);
  if (boundary < 0 || at <= boundary) return { value: raw };
  const ref = raw.slice(at + 1);
  return ref === "" ? { value: raw } : { value: raw.slice(0, at), ref };
};

/** Explicit Git spellings only: an include such as `config/web.yml` is a local path. */
export const isGitSource = (source: string): boolean =>
  source.startsWith("github:") ||
  scpPrefix.test(source) ||
  /^(?:(?:git\+)?(?:https?|ssh|file)|git|ssh\+git):\/\//iu.test(source);

export const gitCloneUrl = (source: string): string => {
  if (!source.startsWith("github:")) return source.replace(/^git\+/iu, "");
  const [owner, repo] = source.slice("github:".length).split("/");
  return owner === undefined || repo === undefined
    ? source
    : `https://github.com/${owner}/${repo.endsWith(".git") ? repo : `${repo}.git`}`;
};

/** Keep the authored repository spelling for include locks, before path and version overrides. */
export const splitGitLocator = (input: string) => {
  const hash = input.indexOf("#");
  const { value, ref } = splitSourceRef(hash < 0 ? input : input.slice(0, hash));
  if (value.startsWith("github:")) {
    const parts = value.split("/");
    return {
      source: parts.slice(0, 2).join("/"),
      subdir: parts.length > 2 ? parts.slice(2).join("/") : undefined,
      ref,
    };
  }
  return { source: value, subdir: hash < 0 ? undefined : input.slice(hash + 1), ref };
};

export const isSafeGitRepository = Schema.is(BuildGitSource.fields.git);
const deviceName = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu;
const safeSubdirSegment = (part: string) =>
  /^[\w.-]+$/u.test(part) && !part.endsWith(".") && !deviceName.test(part);

/** Parse GitHub shorthand or an explicit Git URL, never a local path or an npm package. */
export function parseGitLocator(
  input: string,
): { readonly url: string; readonly ref?: string; readonly subdir?: string } | undefined {
  const explicit = isGitSource(input);
  const shorthand = !explicit || input.startsWith("github:");
  if (shorthand && input.includes("#")) return undefined;
  const { source, ref, subdir } = splitGitLocator(explicit ? input : `github:${input}`);
  if (ref !== undefined && !isLiteralGitRef(ref)) return undefined;
  if (subdir !== undefined && !subdir.split("/").every(safeSubdirSegment)) return undefined;

  if (shorthand && !/^github:[a-z\d][a-z\d-]*\/(?!-)[\w.-]*[\w-]$/iu.test(source)) return undefined;
  const url = gitCloneUrl(source);
  if (!isSafeGitRepository(url) || /[\s\\?]/u.test(url)) return undefined;

  // Check the original path: URL parsing would silently erase `.` and `..` components.
  const scp = scpPrefix.exec(url);
  const location = /^[\w+]+:\/\/([^/]*)\/(.+)$/u.exec(url);
  const authority = location?.[1];
  const local = /^file:\/\//iu.test(url);
  if (authority !== undefined) {
    if ((authority === "") !== local || /(?:^|@)-/u.test(authority)) return undefined;
    const at = authority.lastIndexOf("@");
    if (at >= 0 && (!/^ssh(?:\+git)?:\/\//iu.test(url) || !/^[\w.~][\w.~-]*$/u.test(authority.slice(0, at))))
      return undefined;
  }
  const path = scp === null ? location?.[2] : url.slice(scp[0].length).replace(/^\//u, "");
  if (
    path === undefined ||
    path.startsWith("-") ||
    path.includes("@") ||
    (local ? /%(?!20|7[eE])/u.test(path) : url.includes("%")) ||
    path.split("/").some((part) => part === "" || part === "." || part === "..") ||
    /\.(?:zip|tgz|tar(?:\.gz)?)$/iu.test(path)
  )
    return undefined;

  return {
    url,
    ...(ref === undefined ? {} : { ref }),
    ...(subdir === undefined ? {} : { subdir }),
  };
}
