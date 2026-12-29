import { randomUUID } from "node:crypto";

import { forSnapshotRetention } from "@lando/data-mover/snapshot-removal";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { MessageInfoEvent, commandWarningEvent } from "@lando/sdk/events";
import { ServiceName } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import type { SqlCommandDeps } from "./command-types.ts";
import { DEFAULT_SNAPSHOT_KEEP_LATEST } from "./snapshot-retention.ts";
import { type SqliteHelperContext, runSqliteHelper, withSqliteHelper } from "./sqlite-helper.ts";
import { lockSqliteMutation } from "./sqlite-mutation-session.ts";
import { sqliteRecoveryFailure } from "./sqlite-recovery-failure.ts";
import { sqliteRetentionSelection } from "./sqlite-retention.ts";
import { type SqliteSnapshotDeps, persistSqliteSnapshot, sqliteSnapshotVolume } from "./sqlite-snapshot.ts";
import { withSuspendedSqlite } from "./sqlite-suspension.ts";
import type { SqlFileTarget } from "./target.ts";
import { type SqlPlanService, sqlPlanIdentity } from "./views.ts";

export const mutateSqlite = Effect.fn("Sql.mutateSqlite")(function* (
  deps: SqlCommandDeps,
  sqlite: SqliteSnapshotDeps,
  service: SqlPlanService,
  target: SqlFileTarget,
  operation: "reset" | "import" | "restore",
  prepare?: (helper: SqliteHelperContext) => Effect.Effect<string, unknown>,
  retainSnapshotId?: string,
) {
  const id = randomUUID();
  let captured = false;
  let catalogued = false;
  let verified = false;
  let recoveryScratch = "";
  const result = yield* withSuspendedSqlite(deps, target, (runtime) =>
    withSqliteHelper(
      { ...sqlite, inspect: () => Effect.succeed(runtime) },
      service,
      target,
      (helper) => {
        recoveryScratch = helper.scratchHost;
        return Effect.scoped(
          Effect.gen(function* () {
            // Prepare and verify the source before acquiring the database lock.
            const source = prepare === undefined ? undefined : yield* prepare(helper);
            if (!helper.existed)
              yield* runSqliteHelper(sqlite, target, helper, [
                "sh",
                "-eu",
                "-c",
                'mkdir -p "${1%/*}"; sqlite3 -bail "$1" "PRAGMA user_version=0;"',
                "sqlite-create",
                helper.dbPath,
              ]);
            const locked = yield* lockSqliteMutation({
              sqlite,
              target,
              helper,
              captureRecovery: helper.existed,
            });
            const { backup } = locked;
            if (backup !== undefined) {
              captured = true;
              recoveryScratch = backup.host;
              const engineVersion = yield* backup.version;
              yield* persistSqliteSnapshot(sqlite, deps.plan, target, backup.host, engineVersion, {
                id,
                recoveryReason: operation,
              });
              catalogued = true;
              yield* deps.publish(
                MessageInfoEvent.make({
                  body: `Recovery snapshot ${id} covers only ${target.path} on ${target.name}. Restore with lando db:restore ${id} --service ${target.name}.`,
                  timestamp: yield* DateTime.now,
                }),
              );
            }
            yield* locked.commit(id, source);
            verified = true;
            return catalogued ? id : undefined;
          }),
        );
      },
      { recoveryFile: () => (captured && !catalogued ? recoveryScratch : undefined), mutation: true },
    ),
  ).pipe(
    mapFailures((cause) =>
      captured
        ? sqliteRecoveryFailure(cause, target, {
            operation,
            file: recoveryScratch,
            completed: verified,
            ...(catalogued ? { snapshotId: id } : {}),
          })
        : cause,
    ),
  );

  if (!catalogued) return result;
  const owner = sqlPlanIdentity(deps.plan);
  const store = sqliteSnapshotVolume(deps.plan, target.path);
  const filter = {
    app: store.app,
    store: store.store,
    ownerKey: owner.ownerKey,
    service: ServiceName.make(target.name),
  };
  yield* Effect.gen(function* () {
    const snapshots = yield* deps.listSnapshots(filter).pipe(forSnapshotRetention);
    if (!snapshots.some((snapshot) => snapshot.id === id))
      return yield* Effect.fail(
        new SqlRecoveryUnavailableError({
          message: "Recovery retention cannot locate the newly captured snapshot.",
          service: target.name,
          reason: `The snapshot catalog did not return ${id}.`,
          remediation: "Preserve the recovery files and inspect the snapshot catalog before pruning.",
        }),
      );
    const selection = sqliteRetentionSelection(snapshots, target.path, DEFAULT_SNAPSHOT_KEEP_LATEST, true, [
      id,
      ...(retainSnapshotId === undefined ? [] : [retainSnapshotId]),
    ]);

    yield* deps.pruneSnapshots({
      filter,
      recovery: true,
      keepLatest: selection.keepLatest,
      retainSnapshotIds: selection.retainSnapshotIds,
    });
  }).pipe(
    Effect.catch(() =>
      deps
        .publish(
          commandWarningEvent(
            {
              message: `SQLite ${operation} completed. Recovery snapshot ${id} remains available, but older recovery snapshots could not be pruned.`,
              code: "LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED",
              remediation:
                "Lando retries after the next import, reset, or restore. Run `lando db:snapshots` to see them.",
              context: { service: service.name, operation, recoverySnapshot: id },
            },
            DateTime.nowUnsafe(),
          ),
        )
        .pipe(Effect.catch(() => Effect.logWarning("Could not publish SQLite recovery retention warning."))),
    ),
  );

  return result;
});
