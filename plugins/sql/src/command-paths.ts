import { hostPathIsAbsolute, resolveHostPath } from "@lando/paths/host-directory";
import { type FileIoError, SqlRecoveryUnavailableError, SqlSeedSourceError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { type DumpStdio, exportCompression } from "./command-input.ts";
import type { DbCommandInput, SqlCommandDeps } from "./command-types.ts";
import type { DumpCompression } from "./compression.ts";
import type { SqlTarget } from "./target.ts";

export interface BoundDump {
  readonly path: string;
  readonly stdio: DumpStdio | undefined;
  readonly compression: DumpCompression;
}

type CommonInput = Omit<DbCommandInput, "action" | "file" | "fromPath" | "stdio">;
export type BoundDbCommandInput = CommonInput &
  (
    | { readonly action: "import" | "export"; readonly dump: BoundDump; readonly sourceRoot?: undefined }
    | { readonly action: "seed"; readonly dump?: BoundDump; readonly sourceRoot?: AbsolutePath }
    | {
        readonly action: "snapshot" | "snapshots" | "prune" | "restore" | "reset";
        readonly dump?: undefined;
        readonly sourceRoot?: AbsolutePath;
      }
  );

/** Bind host paths and stream grants before selecting the database implementation. */
export const bindDbCommandPaths = Effect.fn("Sql.bindDbCommandPaths")(function* (
  deps: Pick<SqlCommandDeps, "invocationDirectory" | "canonicalizeSourcePath" | "hostEnvironment">,
  input: DbCommandInput,
  target: SqlTarget,
  stdio: DumpStdio | undefined,
): Effect.fn.Return<BoundDbCommandInput, FileIoError | SqlRecoveryUnavailableError | SqlSeedSourceError> {
  if (
    input.action === "seed" &&
    target.kind !== "file" &&
    [input.file, input.snapshotId, input.fromApp, input.fromPath].filter((source) => source !== undefined)
      .length !== 1
  ) {
    return yield* new SqlSeedSourceError({
      message: `Seed ${target.name} requires exactly one source.`,
      service: target.name,
      remediation: "Pass exactly one dump file, --snapshot <id>, --from-app <id>, or --from-path <dir>.",
    });
  }
  if (
    (input.action === "snapshots" || input.action === "prune" || input.action === "restore") &&
    input.fromApp !== undefined &&
    input.fromPath !== undefined
  ) {
    return yield* new SqlRecoveryUnavailableError({
      message: "Snapshot listing accepts only one explicit source selector.",
      service: target.name,
      reason: "Both --from-app and --from-path were provided.",
      remediation: "Pass either --from-app or --from-path, not both.",
    });
  }
  const { action, file, fromPath, stdio: _grant, ...rest } = input;
  const absolute = (path: string) =>
    hostPathIsAbsolute(path)
      ? Effect.succeed(path)
      : Effect.map(deps.invocationDirectory, (cwd) =>
          resolveHostPath({
            requestedCwd: path,
            baseCwd: cwd,
            platform: process.platform,
            env: deps.hostEnvironment,
          }),
        );
  const bindDump = (path: string) =>
    (path === "-" ? Effect.succeed(path) : absolute(path)).pipe(
      Effect.map((path): BoundDump => ({ path, stdio, compression: exportCompression(input) })),
    );
  if (action === "import" || action === "export") {
    const dump = yield* bindDump(file ?? `${target.name}.sql.gz`);
    return { ...rest, action, dump } satisfies BoundDbCommandInput;
  }
  if (action === "seed" && target.kind === "file") return { ...rest, action } satisfies BoundDbCommandInput;
  if (action === "seed" && file !== undefined) {
    return { ...rest, action, dump: yield* bindDump(file) } satisfies BoundDbCommandInput;
  }
  const sourceRoot =
    fromPath === undefined
      ? undefined
      : yield* absolute(fromPath).pipe(Effect.flatMap(deps.canonicalizeSourcePath));
  return {
    ...rest,
    action,
    ...(sourceRoot === undefined ? {} : { sourceRoot }),
  } satisfies BoundDbCommandInput;
});
