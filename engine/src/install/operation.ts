import { dirname, join, resolve } from "node:path";
import { type PathInputs, makeLandoPaths } from "@lando/paths";
import { PathEnvironmentError, canRepresentOnPath, landoExecutableName } from "@lando/paths/executable";
import { Effect } from "effect";
import { withConfigRootResolution } from "../config/roots";
import { UpdatePermissionError } from "../update/errors";
import { CORE_VERSION } from "../version";
import { readInstallRecord } from "./record";
import { replaceExecutable } from "./replace-executable";

interface InstallOptions extends PathInputs {
  readonly cwd: string;
  readonly executable?: string;
  readonly directory?: string;
  readonly allowDowngrade: boolean;
}

export const install = Effect.fn("Install.install")(function* (options: InstallOptions) {
  if (options.executable === undefined) {
    return yield* new UpdatePermissionError({
      message: "The source CLI is not an installable Lando executable.",
      remediation: "Download the Lando build for your platform and run its meta:install command.",
    });
  }
  const paths = yield* withConfigRootResolution(() => makeLandoPaths(options));
  const directory = options.directory === undefined ? undefined : resolve(options.cwd, options.directory);
  const existing =
    directory === undefined
      ? yield* readInstallRecord(
          paths.installRecordFile,
          join(paths.binDir, landoExecutableName(paths.platform)),
        )
      : undefined;
  const selected =
    directory ?? (existing === undefined ? paths.binDir : dirname(existing.data.executable.path));
  if (!canRepresentOnPath(selected, paths.platform)) {
    return yield* Effect.fail(new PathEnvironmentError(selected));
  }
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
