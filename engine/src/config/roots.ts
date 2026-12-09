import { dirname } from "node:path";

import { makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";
import type { ConfigError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { configFileError } from "./config-file-error.ts";
import { globalConfigIssuesError } from "./global-config-errors.ts";

export const configRootFailure = (error: unknown): ConfigError => {
  if (error instanceof RejectedEnvRoot) return globalConfigIssuesError(error.issues, "");
  if (error instanceof InvalidConfigRoot)
    return globalConfigIssuesError(
      error.issues,
      error.issues[0]?.source && "file" in error.issues[0].source ? error.issues[0].source.file : "",
    );
  if (error instanceof InvalidConfigFile) return configFileError(error);
  throw error;
};

export const withConfigRootResolution = <A>(resolve: () => A): Effect.Effect<A, ConfigError> =>
  Effect.try({
    try: resolve,
    catch: configRootFailure,
  });

// Thin delegations over the single Paths primitive; names/signatures preserved
// so the cold-start fast path and existing call sites keep resolving through one
// resolver. Do not re-inline a `$HOME`/XDG fallback here — keep one resolver
// for all roots.
export const resolveUserDataRoot = (): string => resolveLandoRoots({}, ["userDataRoot"]).userDataRoot;

export const resolveUserConfRoot = (): string => resolveLandoRoots({}, ["userConfRoot"]).userConfRoot;

export const managedFileLedger = (appId: string, userDataRoot?: string): string =>
  makeLandoPaths(userDataRoot === undefined ? {} : { userDataRoot }).managedFileLedger(appId);

export const managedFilesRoot = (appId: string, userDataRoot?: string): string =>
  dirname(managedFileLedger(appId, userDataRoot));
