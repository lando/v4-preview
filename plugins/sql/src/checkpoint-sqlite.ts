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
import { heldSqliteLock, stoppedSqliteContainer } from "./checkpoint-sqlite-locks.ts";
import { stageVerifiedSqliteCheckpoint } from "./checkpoint-sqlite-payload.ts";
import type { SqliteCheckpointMember } from "./checkpoint-target.ts";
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
  const { owner } = yield* admitSqliteCheckpoint(input, member, "restore");
  yield* requireSqliteCompatibleSnapshot(input.snapshot, {
    ...owner,
    service: input.service,
    path: member.target.path,
  });
}, Effect.scoped);

export const restoreCheckpointSqlite = Effect.fn("Sql.restoreCheckpointSqlite")(function* (
  input: Parameters<SnapshotParticipant["restore"]>[0],
  member: SqliteCheckpointMember,
) {
  yield* validateCheckpointSqlite(input, member);
  const { target } = member;
  const held = yield* heldSqliteLock(input);
  if (held?.mode !== "restore" || held.snapshotId !== input.snapshot.id)
    return yield* new SqlRecoveryUnavailableError({
      message: `No exclusive SQLite restore session for ${target.path}.`,
      service: target.name,
      reason: "Restore must hold the database lock continuously from recovery capture to publication.",
      remediation: "Retry the checkpoint restore with the admitted SQLite targets.",
    });
  const verify = held.verify.pipe(Effect.andThen(input.verifyQuiet));
  if (held.publish !== undefined) {
    yield* verify;
    return yield* Effect.uninterruptible(
      input.beforeCommit.pipe(Effect.andThen(held.publish), Effect.andThen(Effect.sync(input.onCommit))),
    );
  }
  const source = yield* stageVerifiedSqliteCheckpoint({
    deps: held.context.deps,
    helper: held.helper,
    target,
    snapshot: input.snapshot,
  });
  yield* verify;
  yield* input.beforeCommit;
  return yield* held.mutation.commit(randomUUID(), source, input.onCommit);
}, Effect.scoped);
