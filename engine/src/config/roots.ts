import { dirname } from "node:path";

import { makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile } from "@lando/paths/config-sources";
import type { ConfigError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { configFileError } from "./config-file-error.ts";

export const withConfigRootResolution = <A>(resolve: () => A): Effect.Effect<A, ConfigError> =>
  Effect.try({
    try: resolve,
    catch: (error) => {
      if (error instanceof InvalidConfigFile) return configFileError(error);
      throw error;
    },
  });

// Thin delegations over the single Paths primitive; names/signatures preserved
// so the cold-start fast path and existing call sites keep resolving through one
// resolver. Do not re-inline a `$HOME`/XDG fallback here — keep one resolver
// for all roots.
export const resolveUserDataRoot = (): string => resolveLandoRoots({}, ["userDataRoot"]).userDataRoot;

export const resolveUserConfRoot = (): string => resolveLandoRoots().userConfRoot;

export const managedFileLedger = (appId: string, userDataRoot?: string): string =>
  makeLandoPaths(userDataRoot === undefined ? {} : { userDataRoot }).managedFileLedger(appId);

export const managedFilesRoot = (appId: string, userDataRoot?: string): string =>
  dirname(managedFileLedger(appId, userDataRoot));
