import { randomUUID } from "node:crypto";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type {
  SnapshotParticipant,
  SnapshotParticipantRestore,
  SnapshotParticipantTarget,
} from "@lando/sdk/plugins";
import type { SnapshotHandle } from "@lando/sdk/schema";
import { Effect } from "effect";
import { admitSqliteCheckpoint, sqliteCheckpointContext } from "./checkpoint-sqlite-context.ts";
import { runFreshSqlite } from "./checkpoint-sqlite-fresh.ts";
import { heldSqliteLock, stoppedSqliteContainer } from "./checkpoint-sqlite-locks.ts";
import { stageVerifiedSqliteCheckpoint } from "./checkpoint-sqlite-payload.ts";
import type { SqliteCheckpointMember } from "./checkpoint-target.ts";
import { sqliteCommandLockKey } from "./sqlite-command-lock.ts";
import { withSqliteHelper } from "./sqlite-helper.ts";
import { persistSqliteSnapshot, requireSqliteCompatibleSnapshot } from "./sqlite-snapshot.ts";
import { createSqliteSnapshot } from "./sqlite-snapshot-capture.ts";

export const captureCheckpointSqlite = Effect.fn("Sql.captureCheckpointSqlite")(function* (
  input: SnapshotParticipantTarget & { readonly onCommit: (handle: SnapshotHandle) => void },
  member: SqliteCheckpointMember,
) {
  const held = yield* heldSqliteLock(input);
  if (held === undefined)
    return yield* new SqlRecoveryUnavailableError({
      message: `No SQLite command lock for ${member.target.path}.`,
      service: input.service,
      reason: "The SQLite file must stay locked throughout checkpoint capture.",
      remediation: "Retry the checkpoint with all selected SQLite files.",
    });
  if (held.mode === "restore") {
    yield* held.verify;
    const backup = held.mutation.backup;
    if (backup === undefined)
      return yield* held.context.refuse("No recovery backup was requested for this locked SQLite file.");
    return yield* persistSqliteSnapshot(
      held.context.deps,
      member.sqlPlan,
      member.target,
      backup.host,
      yield* backup.version,
      { onCommit: input.onCommit, recoveryReason: "restore" },
    );
  }
  const context = yield* sqliteCheckpointContext(input, member, "capture");
  const { stopped, verify } = yield* stoppedSqliteContainer(context);
  const snapshot = yield* createSqliteSnapshot(
    { ...context.deps, inspect: () => Effect.succeed(stopped) },
    member.sqlPlan,
    member.plannedService,
    member.target,
    { onCommit: input.onCommit },
  );
  yield* verify;
  return snapshot;
}, Effect.scoped);

export const validateCheckpointSqlite = Effect.fn("Sql.validateCheckpointSqlite")(function* (
  input: SnapshotParticipantRestore,
  member: SqliteCheckpointMember,
) {
  const { target, plannedService } = member;
  const file = { service: input.service, path: target.path };
  if (!input.seed) {
    const { owner } = yield* admitSqliteCheckpoint(input, member, "restore");
    return yield* requireSqliteCompatibleSnapshot(input.snapshot, { ...owner, ...file });
  }
  const { deps, owner } = yield* sqliteCheckpointContext(input, member, "seed");
  const source = input.snapshot.owner;
  if (source.ownerKey === owner.ownerKey || source.appRoot === owner.appRoot)
    return yield* new SqlRecoveryUnavailableError({
      message: "Cannot seed a SQLite checkpoint into its own checkout.",
      service: input.service,
      reason: "The source and target must have distinct owners.",
      remediation: "Use a fresh worktree for seeding or restore the checkpoint in its original checkout.",
    });
  yield* requireSqliteCompatibleSnapshot(input.snapshot, { ...source, ...file });
  yield* deps.stateStore.withLock(
    sqliteCommandLockKey(owner, input.store),
    withSqliteHelper(
      deps,
      plannedService,
      target,
      (helper) => runFreshSqlite({ deps, target, helper }, "probe"),
      { mutation: "fresh-bind" },
    ),
  );
}, Effect.scoped);

export const restoreCheckpointSqlite = Effect.fn("Sql.restoreCheckpointSqlite")(function* (
  input: Parameters<SnapshotParticipant["restore"]>[0],
  member: SqliteCheckpointMember,
) {
  yield* validateCheckpointSqlite(input, member);
  const { target, plannedService } = member;
  const publish = <E, R>(write: Effect.Effect<unknown, E, R>) =>
    Effect.uninterruptible(
      input.beforeCommit.pipe(Effect.andThen(write), Effect.andThen(Effect.sync(input.onCommit))),
    );
  if (!input.seed) {
    const held = yield* heldSqliteLock(input);
    if (held?.mode !== "restore" || held.snapshotId !== input.snapshot.id)
      return yield* new SqlRecoveryUnavailableError({
        message: `No exclusive SQLite restore session for ${target.path}.`,
        service: target.name,
        reason: "Restore must hold the database lock continuously from recovery capture to publication.",
        remediation: "Retry the checkpoint restore with the admitted SQLite targets.",
      });
    const { deps } = held.context;
    const verify = held.verify.pipe(Effect.andThen(input.verifyQuiet));
    if (held.publish !== undefined) {
      yield* verify;
      return yield* publish(held.publish);
    }
    const source = yield* stageVerifiedSqliteCheckpoint({
      deps,
      helper: held.helper,
      target,
      snapshot: input.snapshot,
    });
    yield* verify;
    yield* input.beforeCommit;
    return yield* held.mutation.commit(randomUUID(), source, input.onCommit);
  }
  const { deps, owner } = yield* sqliteCheckpointContext(input, member, "seed");
  yield* deps.stateStore.withLock(
    sqliteCommandLockKey(owner, input.store),
    withSqliteHelper(
      deps,
      plannedService,
      target,
      Effect.fnUntraced(function* (helper) {
        const destination = { deps, helper, target };
        const source = yield* stageVerifiedSqliteCheckpoint({ ...destination, snapshot: input.snapshot });
        yield* runFreshSqlite(destination, "probe");
        yield* input.verifyQuiet;
        yield* publish(runFreshSqlite(destination, { command: "sqlite-publish", path: source }));
      }),
      { mutation: "fresh-bind" },
    ),
  );
}, Effect.scoped);
