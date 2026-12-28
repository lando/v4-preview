import { dirname, join, resolve } from "node:path";
import { type LandoPaths, type PathInputs, isPathWithin, makeLandoPaths } from "@lando/paths";
import { PathEnvironmentError, canRepresentOnPath } from "@lando/paths/executable";
import { realpathOrDeepestExisting } from "@lando/state-store/paths";
import { Effect } from "effect";
import { withConfigRootResolution } from "../config/roots";
import { UpdatePermissionError } from "../update/errors";
import { CORE_VERSION } from "../version";
import { readInstallRecord } from "./record";
import { replaceExecutable } from "./replace-executable";
import { replacementError } from "./swap-file";

interface InstallOptions extends PathInputs {
  readonly cwd: string;
  readonly executable?: string;
  readonly directory?: string;
  readonly allowDowngrade: boolean;
}

/** Uninstall deletes these directories whole, so only Lando's own bin directory may hold an install. */
const refuseLandoOwnedDirectory = Effect.fnUntraced(function* (directory: string, paths: LandoPaths) {
  const owned = yield* Effect.tryPromise({
    try: async () => {
      const [target, bin, ...roots] = await Promise.all(
        [
          directory,
          paths.binDir,
          paths.roots.userDataRoot,
          paths.roots.userCacheRoot,
          paths.roots.userConfRoot,
        ].map(realpathOrDeepestExisting),
      );
      return target !== undefined && target !== bin && roots.some((root) => isPathWithin(root, target));
    },
    catch: (cause) =>
      replacementError(join(directory, "lando"), "Cannot inspect the install directory.", cause),
  });
  if (!owned) return;
  return yield* new UpdatePermissionError({
    path: directory,
    message: `${directory} is inside Lando's own files, which uninstall deletes.`,
    remediation: `Choose a directory outside Lando's data, cache, and config directories, or leave the directory out to use ${paths.binDir}.`,
  });
});

export const install = Effect.fn("Install.install")(function* (options: InstallOptions) {
  if (options.executable === undefined) {
    return yield* new UpdatePermissionError({
      message: "The source CLI is not an installable Lando executable.",
      remediation: "Download the Lando build for your platform and run its meta:install command.",
    });
  }
  const paths = yield* withConfigRootResolution(() => makeLandoPaths(options));
  const directory = options.directory === undefined ? undefined : resolve(options.cwd, options.directory);
  const existing = directory === undefined ? yield* readInstallRecord(paths.installRecordFile) : undefined;
  const selected =
    directory ?? (existing === undefined ? paths.binDir : dirname(existing.data.executable.path));
  if (!canRepresentOnPath(selected, paths.platform)) {
    return yield* Effect.fail(new PathEnvironmentError(selected));
  }
  if (directory !== undefined) yield* refuseLandoOwnedDirectory(directory, paths);
  return yield* replaceExecutable(
    {
      recordFile: paths.installRecordFile,
      pluginsRoot: paths.pluginsDir,
      platform: paths.platform,
      arch: process.arch,
    },
    {
      kind: "install",
      ...(directory === undefined ? {} : { directory }),
      defaultDirectory: paths.binDir,
      version: CORE_VERSION,
      source: options.executable,
      allowDowngrade: options.allowDowngrade,
    },
  ).pipe(
    Effect.map((outcome) => ({
      ...outcome,
      status: outcome.status === "available" ? ("unchanged" as const) : outcome.status,
    })),
  );
});
