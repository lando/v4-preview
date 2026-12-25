import { appRootFingerprint, makeLandoPaths, resolveLandoRoots, sanitizeAppName } from "@lando/paths";

// Thin delegation over the single Paths primitive; pass the invocation's env so the root follows it.
// Do not re-inline an XDG fallback here — keep one resolver for all roots.
export const resolveUserCacheRoot = (env?: Readonly<Record<string, string | undefined>>): string =>
  resolveLandoRoots(env === undefined ? {} : { env }).userCacheRoot;
export const resolveUserIncludesDir = (): string => makeLandoPaths().userIncludesDir;

const trimTrailingSlashes = (path: string): string => path.replace(/\/+$/u, "");

export const appCommandCachePath = (cacheRoot: string, appName: string, appRoot: string): string =>
  `${trimTrailingSlashes(cacheRoot)}/apps/${sanitizeAppName(appName)}-${appRootFingerprint(appRoot)}/commands.bin`;

export const appToolingCompilationCachePath = (cacheRoot: string, appRoot: string): string =>
  `${trimTrailingSlashes(cacheRoot)}/apps/tooling-${appRootFingerprint(appRoot)}/commands.bin`;

export const appPlanCachePath = (cacheRoot: string, appName: string, appRoot: string): string =>
  `${trimTrailingSlashes(cacheRoot)}/apps/${sanitizeAppName(appName)}-${appRootFingerprint(appRoot)}/plan.bin`;
