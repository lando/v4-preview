import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import enginePackage from "@lando/engine/package.json";
import { gitRepositorySelectors } from "@lando/git/repository-request";

// `bun build --define=__LANDO_CORE_VERSION__=...` substitutes this token in compiled
// artifacts; undeclared in source, so the workspace package version is used.
declare const __LANDO_CORE_VERSION__: string | undefined;

const STAMPED_VERSION: string | undefined =
  typeof __LANDO_CORE_VERSION__ === "string" && __LANDO_CORE_VERSION__.length > 0
    ? __LANDO_CORE_VERSION__
    : undefined;

export const CORE_VERSION: string = STAMPED_VERSION ?? enginePackage.version;

const PLACEHOLDER_CORE_VERSION = "0.0.0";
const DEFAULT_DEV_SERIES = enginePackage.version;
const GIT_DESCRIBE_ARGS = [
  "--no-optional-locks",
  "describe",
  "--tags",
  "--always",
  "--dirty",
  "--match",
  "v[0-9]*",
] as const;
const BARE_SHA_PATTERN = /^(?:g)?([0-9a-f]{7,40})$/i;
const SEMVER_LIKE_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const GIT_SELECTOR_SET: ReadonlySet<string> = new Set(gitRepositorySelectors);
const SOURCE_BUILD_METADATA = "source";

const trimVersion = (value: string): string => value.trim().replace(/\r/g, "");

export const isPlaceholderCoreVersion = (version: string): boolean => {
  const normalized = trimVersion(version).replace(/^v/i, "");
  return (
    normalized === PLACEHOLDER_CORE_VERSION ||
    normalized.startsWith(`${PLACEHOLDER_CORE_VERSION}-`) ||
    normalized.startsWith(`${PLACEHOLDER_CORE_VERSION}+`)
  );
};

const describeSuffix = (
  value: string,
): { readonly rest: string; readonly commits?: string; readonly sha?: string; readonly dirty: boolean } => {
  let rest = value;
  let dirty = false;
  if (rest.endsWith("-dirty")) {
    dirty = true;
    rest = rest.slice(0, -"-dirty".length);
  }
  const match = /-(\d+)-g([0-9a-f]+)$/i.exec(rest);
  if (match?.index === undefined) return { rest, dirty };
  const commits = match[1];
  const sha = match[2];
  if (commits === undefined || sha === undefined) return { rest, dirty };
  return {
    rest: rest.slice(0, match.index),
    commits,
    sha,
    dirty,
  };
};

const withMetadata = (base: string, parts: ReadonlyArray<string | undefined>): string => {
  const metadata = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return metadata.length === 0 ? base : `${base}+${metadata.join(".")}`;
};

/** Normalize a git describe result or version string; undefined for empty input. */
export const normalizeDescribedVersion = (raw: string): string | undefined => {
  const trimmed = trimVersion(raw);
  if (trimmed === "") return undefined;

  const described = describeSuffix(trimmed);
  const base = described.rest.replace(/^v/, "");
  if (SEMVER_LIKE_PATTERN.test(base)) {
    return withMetadata(base, [
      described.commits === undefined || described.sha === undefined
        ? undefined
        : `${described.commits}.g${described.sha}`,
      described.dirty ? "dirty" : undefined,
    ]);
  }

  const shaSource = described.rest.replace(/^g/i, "");
  const sha = BARE_SHA_PATTERN.exec(shaSource)?.[1];
  if (sha !== undefined) {
    return withMetadata(DEFAULT_DEV_SERIES, [sha, described.dirty ? "dirty" : undefined]);
  }

  return trimmed.replace(/^v/, "");
};

const withSourceMetadata = (version: string): string =>
  version.includes("+") ? `${version}.${SOURCE_BUILD_METADATA}` : `${version}+${SOURCE_BUILD_METADATA}`;

/** Pure formatting of a git describe result for a source checkout. */
export const sourceDisplayVersion = (describe: () => string | undefined): string => {
  const raw = describe();
  const normalized = raw === undefined ? undefined : normalizeDescribedVersion(raw);
  const resolved =
    normalized === undefined || isPlaceholderCoreVersion(normalized) ? CORE_VERSION : normalized;
  return withSourceMetadata(resolved);
};

const scrubbedGitEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || GIT_SELECTOR_SET.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
};

const readGitDescribe = (root: string): string | undefined => {
  try {
    const proc = Bun.spawnSync({
      cmd: ["git", ...GIT_DESCRIBE_ARGS],
      cwd: root,
      env: scrubbedGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return undefined;
    const described = trimVersion(new TextDecoder().decode(proc.stdout));
    return described === "" ? undefined : described;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
};

/**
 * Source display version for a Lando checkout at `root`. Git runs only when
 * `root` itself has `.git`, so an engine nested inside the user's app repository
 * never describes that repo; a package with no checkout keeps CORE_VERSION.
 */
export const readSourceDisplayVersion = (root: string): string => {
  if (!existsSync(join(root, ".git"))) return CORE_VERSION;
  return sourceDisplayVersion(() => readGitDescribe(root));
};

let cachedDisplayVersion: string | undefined;

/** The version Lando displays for `version`, `--version`, and help. */
export const displayVersion = (): string => {
  cachedDisplayVersion ??= STAMPED_VERSION ?? readSourceDisplayVersion(resolve(import.meta.dir, "../.."));
  return cachedDisplayVersion;
};
