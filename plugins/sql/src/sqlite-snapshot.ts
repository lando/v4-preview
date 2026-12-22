import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { withSnapshotCaptureLock } from "@lando/data-mover/snapshot-captures";
import { snapshotArchivePath, snapshotPaths, sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";

import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError, StateStoreError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  SNAPSHOT_INFO_VERSION,
  ServiceName,
  SnapshotInfo,
  snapshotHandle,
} from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { DateTime, Effect, Schema } from "effect";

import { packSqliteTarFile } from "./sqlite-archive.ts";
import { type SqliteHelperDeps, requireSqliteDatabaseHeader } from "./sqlite-helper.ts";
import type { SqlFileTarget } from "./target.ts";
import { type SqlPlan, sqlPlanDataId, sqlPlanIdentity } from "./views.ts";

export const SqliteSnapshotInfo = Schema.Struct({
  ...SnapshotInfo.fields,
  metadata: Schema.Struct({
    service: ServiceName,
    family: Schema.Literal("sqlite"),
    path: Schema.String,
    version: Schema.String,
    recoveryReason: Schema.Literals(["manual", "reset", "restore", "import"]),
  }),
});
export type SqliteRecoveryReason = typeof SqliteSnapshotInfo.Type.metadata.recoveryReason;

export type SqliteSnapshotDeps = SqliteHelperDeps & {
  readonly paths: SqliteHelperDeps["paths"] & { readonly snapshotsDir: string };
  readonly stateStore: StateStoreShape;
};

export const sqliteSnapshotVolume = (plan: SqlPlan, path: string) => ({
  app: sqlPlanDataId(plan),
  store: sqliteSnapshotStore(path),
});

export const sqliteSnapshotMetadata = (input: {
  readonly service: string;
  readonly path: string;
  readonly version: string;
  readonly recoveryReason: SqliteRecoveryReason;
}) => ({
  service: ServiceName.make(input.service),
  path: input.path,
  family: "sqlite" as const,
  version: input.version,
  recoveryReason: input.recoveryReason,
});

export const sqliteSnapshotsCompatible = (
  source: SnapshotInfo | undefined,
  context: {
    readonly ownerKey: string;
    readonly appRoot: string;
    readonly service: string;
    readonly path: string;
  },
): boolean =>
  source?.metadata !== undefined &&
  source.format === "tar" &&
  source.store.store === sqliteSnapshotStore(context.path) &&
  source.metadata.family === "sqlite" &&
  source.owner.ownerKey === context.ownerKey &&
  source.owner.appRoot === context.appRoot &&
  source.metadata.service === context.service &&
  source.metadata.path === context.path;

export const requireSqliteCompatibleSnapshot = (
  source: SnapshotInfo | undefined,
  context: {
    readonly ownerKey: string;
    readonly appRoot: string;
    readonly service: string;
    readonly path: string;
  },
): Effect.Effect<void, SqlRecoveryUnavailableError> =>
  sqliteSnapshotsCompatible(source, context)
    ? Effect.void
    : Effect.fail(
        new SqlRecoveryUnavailableError({
          message: `Snapshot ${source?.id ?? "(missing)"} is not compatible with SQLite path ${context.path}.`,
          service: context.service,
          reason: "Snapshot ownership, archive format, store, service, or path does not match.",
          remediation: "Use a matching SQLite snapshot, or move data with logical export and import.",
        }),
      );

export const sqliteSnapshotCatalogFailure = (service: string, message: string, cause: unknown) =>
  new SqlRecoveryUnavailableError({
    message,
    service,
    reason: cause instanceof StateStoreError ? cause.reason : String(cause),
    ...(cause instanceof StateStoreError && cause.reason === "newer-version" ? { cause } : {}),
    remediation: storeErrorRemediation(
      cause,
      "Inspect the Lando snapshot store under the configured userDataRoot.",
    ),
  });

export const persistSqliteSnapshot = Effect.fn("Sql.persistSqliteSnapshot")(function* (
  deps: Pick<SqliteSnapshotDeps, "paths" | "stateStore">,
  plan: SqlPlan,
  target: SqlFileTarget,
  stagedHost: string,
  version: string,
  options: {
    readonly id?: string;
    readonly label?: string;
    readonly recoveryReason?: SqliteRecoveryReason;
  },
) {
  const owner = sqlPlanIdentity(plan);
  const store = sqliteSnapshotVolume(plan, target.path);
  yield* requireSqliteDatabaseHeader(stagedHost, target.name, "Cannot preserve the SQLite recovery payload.");
  const id = options.id ?? randomUUID();
  const createdAt = yield* DateTime.now;
  const address = { owner, store, id, format: "tar" as const };
  const resolved = yield* snapshotPaths(deps.paths, { ownerKey: owner.ownerKey, store, id }).pipe(
    mapFailures((cause) =>
      sqliteSnapshotCatalogFailure(target.name, "Cannot resolve the SQLite snapshot catalog.", cause),
    ),
  );
  const directory = resolved.store;
  yield* Effect.tryPromise({
    try: () => mkdir(directory, { recursive: true, mode: 0o755 }),
    catch: (cause) =>
      sqliteSnapshotCatalogFailure(
        target.name,
        "Cannot create the SQLite snapshot catalog directory.",
        cause,
      ),
  });
  const archivePath = yield* snapshotArchivePath(deps.paths, address).pipe(
    mapFailures((cause) =>
      sqliteSnapshotCatalogFailure(target.name, "Cannot resolve the SQLite snapshot archive.", cause),
    ),
  );
  // `destroy --purge` deletes an archive that has no sidecar, so hold its lock out until this one does.
  return yield* withSnapshotCaptureLock(
    deps.stateStore,
    { ownerKey: owner.ownerKey, store: store.store },
    () =>
      Effect.gen(function* () {
        const packed = yield* Effect.tryPromise({
          try: () => packSqliteTarFile(stagedHost, archivePath),
          catch: (cause) =>
            sqliteSnapshotCatalogFailure(target.name, "Cannot write the SQLite snapshot archive.", cause),
        }).pipe(Effect.uninterruptible);
        const catalogWriteFailure = (cause: unknown) =>
          new SqlRecoveryUnavailableError({
            message: `SQLite recovery archive ${id} was captured but could not be cataloged.`,
            service: target.name,
            reason: cause instanceof StateStoreError ? cause.reason : String(cause),
            ...(cause instanceof StateStoreError && cause.reason === "newer-version" ? { cause } : {}),
            recoveryFile: archivePath,
            remediation: storeErrorRemediation(
              cause,
              `Preserve ${archivePath}, which contains only ${target.path} on ${target.name}. The snapshot is not cataloged, so db:restore cannot resolve its ID yet. Resolve snapshot-store access before retrying.`,
            ),
          });
        const info: typeof SqliteSnapshotInfo.Type = {
          owner,
          id,
          store,
          digest: packed.digest,
          sizeBytes: packed.sizeBytes,
          createdAt,
          format: "tar",
          ...(options.label === undefined ? {} : { label: options.label }),
          metadata: sqliteSnapshotMetadata({
            service: target.name,
            path: target.path,
            version,
            recoveryReason: options.recoveryReason ?? "manual",
          }),
        };
        const bucket = yield* deps.stateStore
          .open({
            root: { path: AbsolutePath.make(directory) },
            key: `${id}.json`,
            schema: SqliteSnapshotInfo,
            version: SNAPSHOT_INFO_VERSION,
            codec: "json",
            onCorrupt: "fail",
          })
          .pipe(mapFailures(catalogWriteFailure));
        yield* bucket.set(info).pipe(mapFailures(catalogWriteFailure));
        return snapshotHandle(info);
      }),
  ).pipe(
    mapFailures((cause) =>
      cause instanceof StateStoreError
        ? new SqlRecoveryUnavailableError({
            message: "Cannot get exclusive access to the SQLite snapshot catalog.",
            service: target.name,
            reason: cause.reason,
            remediation: cause.remediation,
          })
        : cause,
    ),
  );
});
