import { isAbsolute, posix } from "node:path";
import type { IncludeEntry, LandofileShape } from "@lando/sdk/schema";
import {
  gitCloneUrl,
  isGitSource,
  isLiteralGitRef,
  parseGitLocator,
  splitGitLocator,
  splitSourceRef,
} from "@lando/source-acquisition/locator";
import type { NormalizedInclude } from "./include-context.ts";
import { includeError } from "./include-guard.ts";
import type { LandofileProvenance } from "./provenance.ts";
import { hasToolingIncludes } from "./tooling-include-entries.ts";

export const normalizeInclude = (entry: IncludeEntry): NormalizedInclude =>
  typeof entry === "string"
    ? { source: entry }
    : {
        source: entry.source,
        ...(entry.path === undefined ? {} : { path: entry.path }),
        ...(entry.version === undefined ? {} : { version: entry.version }),
      };
export const authoredIncludeEntries = (
  landofile: Pick<LandofileShape, "include" | "includes">,
): ReadonlyArray<IncludeEntry> => authoredIncludeEntriesWithPaths(landofile).map(({ entry }) => entry);
export const authoredIncludeEntriesWithPaths = (
  landofile: Pick<LandofileShape, "include" | "includes">,
  provenance?: LandofileProvenance | undefined,
) => [
  ...(landofile.includes ?? []).flatMap((entry, index) =>
    typeof entry === "string" || entry.kind !== "tooling"
      ? [
          {
            entry,
            path: provenance?.origins.children.get("includes")?.children.get(index)?.source.path ?? [
              "includes",
              index,
            ],
          },
        ]
      : [],
  ),
  ...(landofile.include ?? []).map((entry, index) => ({
    entry,
    path: provenance?.origins.children.get("include")?.children.get(index)?.source.path ?? ["include", index],
  })),
];
export const hasResolvableIncludes = (
  landofile: Pick<LandofileShape, "include" | "includes" | "toolingIncludes">,
): boolean => authoredIncludeEntries(landofile).length > 0 || hasToolingIncludes(landofile);

const safeRelativeSubpath = (subpath: string | undefined, source: string): string => {
  if (subpath === undefined || subpath.trim() === "")
    throw includeError({
      message: `Remote include ${source} must specify a fragment path.`,
      source,
      kind: "subpath-invalid",
      remediation: "Set includes[].path to a relative YAML fragment path inside the remote source.",
    });
  const slashPath = subpath.replace(/\\/gu, "/");
  if (isAbsolute(subpath) || slashPath.startsWith("/"))
    throw includeError({
      message: `Include subpath must be relative: ${subpath}`,
      source,
      kind: "subpath-invalid",
    });
  const normalized = posix.relative("/", posix.resolve("/", slashPath));
  if (
    normalized === "" ||
    posix.normalize(slashPath).startsWith("../") ||
    slashPath === ".." ||
    /^[A-Za-z]:/u.test(slashPath)
  )
    throw includeError({
      message: `Include subpath escapes the source root: ${subpath}`,
      source,
      kind: "subpath-invalid",
    });
  return normalized;
};
export const classify = (source: string): "local" | "user" | "git" | "npm" => {
  if (source.startsWith("user:")) return "user";
  if (source.startsWith("npm:")) return "npm";
  if (isGitSource(source)) return "git";
  return "local";
};

const splitInlineFragment = (source: string, nameParts: 1 | 2) => {
  const parts = source.split("/");
  return { name: parts.slice(0, nameParts).join("/"), subpath: parts.slice(nameParts).join("/") };
};

export const parseGitInclude = (
  entry: NormalizedInclude,
): {
  readonly sourceId: string;
  readonly cloneUrl: string;
  readonly path: string;
  readonly ref?: string;
} => {
  // Legacy includes normalize fragment paths and let named fields replace inline selectors.
  const parsed = splitGitLocator(entry.source);
  const path = safeRelativeSubpath(entry.path ?? parsed.subdir, entry.source);
  const ref = entry.version ?? parsed.ref;
  if (ref !== undefined && !isLiteralGitRef(ref))
    throw includeError({
      message: `Invalid git include ref ${ref} for ${entry.source}.`,
      source: entry.source,
      kind: "source-unresolved",
      remediation: "Use a valid git tag, branch, or full commit SHA.",
    });
  if (entry.source.includes("#") && !parseGitLocator(entry.source))
    throw includeError({
      message: "Invalid Git include URL or fragment path.",
      source: entry.source,
      kind: "subpath-invalid",
      remediation: "Use a Git URL followed by an optional @ref and a relative #path to the fragment.",
    });
  return {
    sourceId: `${parsed.source}/${path}`,
    cloneUrl: gitCloneUrl(parsed.source),
    path,
    ...(ref === undefined ? {} : { ref }),
  };
};
export const parseNpmInclude = (
  entry: NormalizedInclude,
): {
  readonly sourceId: string;
  readonly packageSpec: string;
  readonly packageName: string;
  readonly requestedVersion?: string;
  readonly path: string;
} => {
  const parsed = splitSourceRef(entry.source.slice("npm:".length));
  const requestedVersion = entry.version ?? parsed.ref;
  const { name: packageName, subpath } = splitInlineFragment(
    parsed.value,
    parsed.value.startsWith("@") ? 2 : 1,
  );
  const packageSpec = requestedVersion === undefined ? packageName : `${packageName}@${requestedVersion}`;
  const path = safeRelativeSubpath(entry.path ?? subpath, entry.source);
  return {
    sourceId: `npm:${packageName}/${path}`,
    packageSpec,
    packageName,
    ...(requestedVersion === undefined ? {} : { requestedVersion }),
    path,
  };
};
