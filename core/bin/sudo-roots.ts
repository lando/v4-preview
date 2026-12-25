/**
 * The roots the sudo guard must protect. Cold path: `@lando/paths` is Effect-free.
 */
import { type ColdConfigSnapshot, resolveConfigDiscovery, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";

/** Config the dispatcher reports as a structured error once a command needs the roots. */
export const isRootRefusal = (error: unknown): boolean =>
  error instanceof InvalidConfigFile ||
  error instanceof RejectedEnvRoot ||
  error instanceof InvalidConfigRoot;

export const sudoGuardRoots = (
  env: Readonly<Record<string, string | undefined>>,
  coldConfig?: ColdConfigSnapshot,
): ReadonlyArray<string> => {
  try {
    const roots = resolveLandoRoots({ env, coldConfig });
    return [roots.userDataRoot, roots.userConfRoot, roots.userCacheRoot];
  } catch (error) {
    if (!isRootRefusal(error)) throw error;
    // Commands refuse the uncertain roots themselves; config repair can still write the config folder.
    try {
      return [resolveConfigDiscovery({ env, coldConfig }).userConfRoot];
    } catch (discoveryError) {
      if (isRootRefusal(discoveryError)) return [];
      throw discoveryError;
    }
  }
};
