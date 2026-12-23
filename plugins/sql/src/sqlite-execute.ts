import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryOperationError, SqlSeedSourceError } from "@lando/sdk/errors";
import type { DataTransferResult, SnapshotId, SnapshotInfo } from "@lando/sdk/schema";
import { Effect, absurd } from "effect";

import type { BoundDbCommandInput } from "./command-paths.ts";
import type { SqlCommandDeps } from "./command-types.ts";
import { snapshotArchiveFormat } from "./compression.ts";
import { removeConfirmedSnapshots } from "./snapshot-retention.ts";
import { resolveSnapshotSource } from "./snapshot-source.ts";
import { prepareSqliteCommand } from "./sqlite-command-preparation.ts";
import { exportSqliteDump } from "./sqlite-dump.ts";
import { hostFileSize, requireSqliteDatabaseHeader, sqliteScratchFile } from "./sqlite-helper.ts";
import { prepareSqliteImportPayload } from "./sqlite-import-payload.ts";
import { requireSqliteIntegrity } from "./sqlite-integrity.ts";
import { mutateSqlite } from "./sqlite-mutation.ts";
import { requireSqliteCompatibleSnapshot } from "./sqlite-snapshot.ts";
import { createSqliteSnapshot } from "./sqlite-snapshot-capture.ts";
import { copySqliteSnapshotArchive, extractSqliteSnapshotArchiveToFile } from "./sqlite-snapshot-transfer.ts";
import type { SqlFileTarget } from "./target.ts";

export const executeSqliteCommand = Effect.fn("Sql.executeSqliteCommand")(function* (
  deps: SqlCommandDeps,
  input: BoundDbCommandInput,
  target: SqlFileTarget,
) {
  if (input.action === "seed") {
    return yield* Effect.fail(
      new SqlSeedSourceError({
        message: `Seed is not supported for SQLite file target ${target.name}.`,
        service: target.name,
        sourceFamily: "sqlite",
        remediation: "Use db:import, db:restore, or db:reset against the SQLite file instead.",
      }),
    );
  }
  const {
    service,
    sqlite,
    owner,
    store,
    steps,
    restoreSource,
    pruneFilter,
    pruneCandidates,
    progress,
    dump,
    lockKey,
  } = yield* prepareSqliteCommand(deps, input, target);
  let snapshotId: string | undefined;
  let recoverySnapshotId: string | undefined;
  let listedSnapshots: ReadonlyArray<SnapshotInfo> | undefined;
  let prunedSnapshotIds: ReadonlyArray<SnapshotId> | undefined;
  let retentionApplied: boolean | undefined;
  let transfer: DataTransferResult | undefined;
  let format: "sql" | "sqlite" | undefined;

  const withSqliteLock = <A, E>(body: Effect.Effect<A, E>) => sqlite.stateStore.withLock(lockKey, body);

  switch (input.action) {
    case "export": {
      const exported = yield* exportSqliteDump({
        sqlite,
        service,
        target,
        destination:
          input.dump.stdio?._tag === "stdout" ? input.dump.stdio : { _tag: "file", path: input.dump.path },
        compression: input.dump.compression,
        ...(input.compressionLevel === undefined ? {} : { compressionLevel: input.compressionLevel }),
      });
      transfer = exported;
      format = exported.format;
      break;
    }
    case "import":
      if (dump === undefined) return yield* Effect.die("SQLite import dump was not prepared.");
      transfer = yield* Effect.gen(function* () {
        const workingPath = dump.path;
        recoverySnapshotId = yield* withSqliteLock(
          mutateSqlite(deps, sqlite, service, target, "import", (helper) =>
            prepareSqliteImportPayload(
              { sqlite, target, helper },
              { path: workingPath, digest: dump.digest },
            ).pipe(
              Effect.map((payload) => {
                format = payload.format;
                return payload.path;
              }),
            ),
          ),
        );
        return { accelerated: false as const, sizeBytes: hostFileSize(workingPath) };
      });
      break;
    case "reset":
      recoverySnapshotId = yield* withSqliteLock(mutateSqlite(deps, sqlite, service, target, "reset"));
      break;
    case "snapshot": {
      const handle = yield* withSqliteLock(
        createSqliteSnapshot(sqlite, deps.plan, service, target, {
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(input.compression === undefined ? {} : { format: snapshotArchiveFormat[input.compression] }),
          recoveryReason: "manual",
        }),
      );
      snapshotId = handle.id;
      break;
    }
    case "snapshots": {
      const filter = yield* resolveSnapshotSource({
        plan: deps.plan,
        findAppliedSource: deps.findAppliedSource,
        store: store.store,
        ownerKey: owner.ownerKey,
        ...(deps.plan.identity?.repoGroupKey === undefined
          ? {}
          : { repoGroupKey: deps.plan.identity.repoGroupKey }),
        service: target.name,
        ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
        ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
      });
      listedSnapshots = yield* deps.listSnapshots(filter);
      break;
    }
    case "prune": {
      if (input.preview === true) {
        prunedSnapshotIds = [];
        retentionApplied = false;
        break;
      }
      if (pruneFilter === undefined || pruneCandidates === undefined)
        return yield* Effect.die(new Error("retention was not prepared"));
      prunedSnapshotIds = yield* withSqliteLock(
        removeConfirmedSnapshots(deps, pruneFilter, {
          snapshots: pruneCandidates,
          recovery: input.recovery === true,
        }),
      );
      retentionApplied = true;
      break;
    }
    case "restore": {
      if (restoreSource === undefined) return yield* Effect.die(new Error("Restore source was not resolved"));
      snapshotId = restoreSource.id;
      yield* withSqliteLock(
        Effect.gen(function* () {
          recoverySnapshotId = yield* mutateSqlite(
            deps,
            sqlite,
            service,
            target,
            "restore",
            (helper) =>
              Effect.gen(function* () {
                yield* requireSqliteCompatibleSnapshot(restoreSource, {
                  ownerKey: owner.ownerKey,
                  appRoot: owner.appRoot,
                  service: target.name,
                  path: target.path,
                });
                const archive = sqliteScratchFile(helper, ".archive");
                const payload = sqliteScratchFile(helper, ".sqlite");
                const format = yield* copySqliteSnapshotArchive(
                  sqlite,
                  restoreSource,
                  archive.host,
                  target.name,
                );
                yield* extractSqliteSnapshotArchiveToFile(
                  { path: archive.host, format },
                  payload.host,
                  target.name,
                );
                yield* requireSqliteDatabaseHeader(
                  payload.host,
                  target.name,
                  "Restore did not produce a regular SQLite database.",
                );
                yield* requireSqliteIntegrity(sqlite, target, helper, payload.target);
                return payload.target;
              }),
            restoreSource.id,
          );
        }),
      );
      break;
    }
    default:
      return absurd<never>(input);
  }

  yield* progress.complete.pipe(
    mapFailures((cause) =>
      recoverySnapshotId === undefined
        ? cause
        : new SqlRecoveryOperationError({
            message: `${input.action} completed for ${target.path}, but completion notification failed.`,
            service: target.name,
            operation: input.action === "import" || input.action === "restore" ? input.action : "reset",
            recoverySnapshotId,
            cause,
            remediation: `Recovery ${recoverySnapshotId} covers only ${target.path} on ${target.name}. Check database state before retrying.`,
          }),
    ),
  );
  const seedStatus: "seeded" | undefined = undefined;
  return {
    service: target.name,
    family: target.family,
    steps,
    redactionTokens: [],
    ...(input.dump === undefined ? {} : { file: input.dump.path }),
    ...(format === undefined ? {} : { format }),
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(recoverySnapshotId === undefined ? {} : { recoverySnapshotId, recoveryPath: target.path }),
    ...(recoverySnapshotId === undefined &&
    (input.action === "import" || input.action === "restore" || input.action === "reset")
      ? { recoverySkipped: "database-missing" as const }
      : {}),
    ...(listedSnapshots === undefined ? {} : { snapshots: listedSnapshots }),
    ...(pruneCandidates === undefined
      ? {}
      : { pruneCandidates: pruneCandidates.map((snapshot) => snapshot.id) }),
    ...(prunedSnapshotIds === undefined ? {} : { prunedSnapshotIds }),
    ...(retentionApplied === undefined ? {} : { retentionApplied }),
    ...(seedStatus === undefined ? {} : { seedStatus }),
    ...(transfer?.accelerated === undefined ? {} : { accelerated: transfer.accelerated }),
    ...(transfer?.sizeBytes === undefined ? {} : { sizeBytes: transfer.sizeBytes }),
  };
}, Effect.scoped);
