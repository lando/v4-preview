import { makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";

// Thin delegation over the single Paths primitive; pass the invocation's env so the root follows it.
// Do not re-inline an XDG fallback here — keep one resolver for all roots.
export const resolveUserCacheRoot = (env?: Readonly<Record<string, string | undefined>>): string =>
  resolveLandoRoots(env === undefined ? {} : { env }).userCacheRoot;
export const resolveUserIncludesDir = (): string => makeLandoPaths().userIncludesDir;

const trimTrailingSlashes = (path: string): string => path.replace(/\/+$/u, "");

const sanitizeAppName = (appName: string): string => {
  const cleaned = appName.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  // Reject all-dot names (`.`, `..`, `...`) so they can't escape the
  // `<cacheRoot>/apps/<name>/` namespace via path normalization.
  if (cleaned.length === 0 || /^\.+$/u.test(cleaned)) return "unnamed";
  return cleaned;
};

// Short, stable fingerprint of an absolute app root path. Two apps that
// share `name:` but live in different directories must not overwrite each
// other's app-scoped caches; 12 hex chars (48 bits) is enough to avoid
// collisions across one user's filesystem while keeping the dir name
// grep-friendly.
const appRootFingerprint = (appRoot: string): string => sha256Hex(appRoot).slice(0, 12);

export const appCommandCachePath = (cacheRoot: string, appName: string, appRoot: string): string =>
  `${trimTrailingSlashes(cacheRoot)}/apps/${sanitizeAppName(appName)}-${appRootFingerprint(appRoot)}/commands.bin`;

export const appToolingCompilationCachePath = (cacheRoot: string, appRoot: string): string =>
  `${trimTrailingSlashes(cacheRoot)}/apps/tooling-${appRootFingerprint(appRoot)}/commands.bin`;

export const appPlanCachePath = (cacheRoot: string, appName: string, appRoot: string): string =>
  `${trimTrailingSlashes(cacheRoot)}/apps/${sanitizeAppName(appName)}-${appRootFingerprint(appRoot)}/plan.bin`;
