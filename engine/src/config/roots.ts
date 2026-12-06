import { dirname } from "node:path";

import { makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { InvalidConfigFile, RejectedEnvRoot } from "@lando/paths/config-sources";
import type { ConfigError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { configFileError } from "./config-file-error.ts";
import { globalConfigIssuesError, rejectedEnvSettingIssue } from "./global-config-errors.ts";

export const configRootFailure = (error: unknown): ConfigError => {
  if (error instanceof RejectedEnvRoot)
    return globalConfigIssuesError(error.rejected.map(rejectedEnvSettingIssue), "");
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
