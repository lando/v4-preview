import { mapFailures } from "@lando/sdk/command-result";
import type {
  SnapshotParticipant,
  SnapshotParticipantServices,
  SnapshotParticipantTarget,
} from "@lando/sdk/plugins";
import type { SnapshotHandle } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, absurd } from "effect";
import {
  CheckpointRecoveryObservation,
  observeCheckpointRecoveryVersion,
} from "./checkpoint-recovery-observation.ts";
import { restoreCheckpointServer, validateCheckpointServer } from "./checkpoint-server.ts";
import {
  captureCheckpointSqlite,
  restoreCheckpointSqlite,
  validateCheckpointSqlite,
} from "./checkpoint-sqlite.ts";
import { admitSqliteCheckpoint } from "./checkpoint-sqlite-context.ts";
import { withSqliteCaptureLocks, withSqliteRestoreLocks } from "./checkpoint-sqlite-locks.ts";
import {
  type SqlCheckpointMember,
  checkpointMember,
  checkpointSqlFailure,
  checkpointSqlStores,
} from "./checkpoint-target.ts";
import { unavailableCheckpointVersion } from "./checkpoint-version.ts";
import { runParticipantCommand } from "./command-runtime.ts";
import { recoveryUnavailable } from "./runtime-observation.ts";
import { requireExclusiveRestoreVolume } from "./volume-target.ts";

const withParticipantAccess = <A, E, R>(effect: Effect.Effect<A, E, PrivateFileAccessService | R>) =>
  Effect.serviceOption(PrivateFileAccessService).pipe(
    Effect.flatMap((access) =>
      Option.isSome(access)
        ? effect.pipe(Effect.provideService(PrivateFileAccessService, access.value))
        : effect.pipe(Effect.provide(PrivateFileAccessService.layer)),
    ),
    Effect.scoped,
  );

type OnCommit = (handle: SnapshotHandle) => void;
type PreparedCapture = Effect.Success<ReturnType<SnapshotParticipant["prepareCapture"]>>;

const captureServer = Effect.fn("Sql.checkpointCapture")(function* (
  input: SnapshotParticipantTarget,
  member: SqlCheckpointMember,
  onCommit: OnCommit,
) {
  const provider = yield* RuntimeProvider;
  let committed: SnapshotHandle | undefined;
  yield* withParticipantAccess(
    runParticipantCommand(
      { action: "snapshot", service: input.service },
      {
        ...input,
        provider,
        target: member.target,
        onCapture: (handle) => {
          committed = handle;
          onCommit(handle);
        },
      },
    ),
  );
  if (committed === undefined)
    return yield* recoveryUnavailable(
      input.service,
      "The data mover did not acknowledge the committed database snapshot.",
      "Inspect the snapshot catalog before retrying.",
    );
  return committed;
});

export const snapshotParticipant: SnapshotParticipant = {
  stores: checkpointSqlStores,
  withCaptureLocks: withSqliteCaptureLocks,
  withRestoreLocks: withSqliteRestoreLocks,
  prepareCapture: Effect.fn("Sql.prepareCheckpointCapture")(
    function* (
      input: SnapshotParticipantTarget,
      reason: "manual" | "pre-restore",
    ): Effect.fn.Return<PreparedCapture, unknown, SnapshotParticipantServices> {
      const member = yield* checkpointMember(input);
      const failure = (cause: unknown) => checkpointSqlFailure(input.service, cause);
      switch (member.kind) {
        case "sqlite":
          yield* admitSqliteCheckpoint(input, member, "capture");
          return (onCommit: OnCommit) =>
            captureCheckpointSqlite({ ...input, onCommit }, member).pipe(mapFailures(failure));
        case "sql": {
          yield* requireExclusiveRestoreVolume(member.sqlPlan, member.plannedService, member.mount);
          const observed = yield* observeCheckpointRecoveryVersion(input, member, reason);
          if (
            observed?.version === undefined &&
            member.plannedService.dataVersion?.series?.image === undefined
          )
            return yield* unavailableCheckpointVersion(input.service);
          return (onCommit: OnCommit) =>
            captureServer(input, member, onCommit).pipe(
              Effect.provideService(CheckpointRecoveryObservation, { observed }),
              mapFailures(failure),
            );
        }
        default:
          return absurd(member);
      }
    },
    (effect, { service }) => effect.pipe(mapFailures((cause) => checkpointSqlFailure(service, cause))),
  ),
  validate: Effect.fn("Sql.checkpointValidate")(
    function* (input) {
      const member = yield* checkpointMember(input);
      switch (member.kind) {
        case "sql":
          return yield* validateCheckpointServer(input, member);
        case "sqlite":
          return yield* validateCheckpointSqlite(input, member);
        default:
          return absurd(member);
      }
    },
    (effect, { service }) => effect.pipe(mapFailures((cause) => checkpointSqlFailure(service, cause))),
  ),
  restore: Effect.fn("Sql.checkpointRestore")(
    function* (input) {
      const member = yield* checkpointMember(input);
      switch (member.kind) {
        case "sql":
          return yield* restoreCheckpointServer(input, member);
        case "sqlite":
          return yield* restoreCheckpointSqlite(input, member);
        default:
          return absurd(member);
      }
    },
    (effect, { service }) => effect.pipe(mapFailures((cause) => checkpointSqlFailure(service, cause))),
  ),
};
