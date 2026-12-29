import { mapFailures } from "@lando/sdk/command-result";
import type {
  SnapshotParticipant,
  SnapshotParticipantRestore,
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
import { requireStreamingSeedSource } from "./seed-source.ts";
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
type RestoreAdmission = Effect.Success<ReturnType<SnapshotParticipant["validate"]>>;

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

const prepareServerCapture = Effect.fnUntraced(function* (
  input: SnapshotParticipantTarget,
  member: SqlCheckpointMember,
  capture: NonNullable<Effect.Success<typeof CheckpointRecoveryObservation>>,
) {
  if (
    capture.observed?.version === undefined &&
    member.plannedService.dataVersion?.series?.image === undefined
  )
    return yield* unavailableCheckpointVersion(input.service);
  return (onCommit: OnCommit) =>
    captureServer(input, member, onCommit).pipe(
      Effect.provideService(CheckpointRecoveryObservation, capture),
      mapFailures((cause) => checkpointSqlFailure(input.service, cause)),
    );
});

export const snapshotParticipant: SnapshotParticipant = {
  stores: checkpointSqlStores,
  withCaptureLocks: withSqliteCaptureLocks,
  withRestoreLocks: withSqliteRestoreLocks,
  prepareCapture: Effect.fn("Sql.prepareCheckpointCapture")(
    function* (
      input: SnapshotParticipantTarget,
    ): Effect.fn.Return<PreparedCapture, unknown, SnapshotParticipantServices> {
      const member = yield* checkpointMember(input);
      switch (member.kind) {
        case "sqlite":
          yield* admitSqliteCheckpoint(input, member, "capture");
          return (onCommit: OnCommit) =>
            captureCheckpointSqlite({ ...input, onCommit }, member).pipe(
              mapFailures((cause) => checkpointSqlFailure(input.service, cause)),
            );
        case "sql": {
          yield* requireExclusiveRestoreVolume(member.sqlPlan, member.plannedService, member.mount);
          const observed = yield* observeCheckpointRecoveryVersion(input, member);
          return yield* prepareServerCapture(input, member, { observed, recoveryReason: "manual" });
        }
        default:
          return absurd(member);
      }
    },
    (effect, { service }) => effect.pipe(mapFailures((cause) => checkpointSqlFailure(service, cause))),
  ),
  validate: Effect.fn("Sql.checkpointValidate")(
    function* (
      input: SnapshotParticipantRestore,
    ): Effect.fn.Return<RestoreAdmission, unknown, SnapshotParticipantServices> {
      const member = yield* checkpointMember(input);
      switch (member.kind) {
        case "sql": {
          const admission = yield* validateCheckpointServer(input, member);
          if (admission.kind === "seed") return admission;
          const { runtime, observed } = admission;
          return {
            kind: "sql",
            runtime,
            prepareRecovery: prepareServerCapture(input, member, { observed, recoveryReason: "restore" }),
          };
        }
        case "sqlite":
          yield* validateCheckpointSqlite(input, member);
          if (input.seed) return { kind: "seed" };
          return { kind: "sqlite", prepareRecovery: snapshotParticipant.prepareCapture(input) };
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
  validateSeedSource: Effect.fn("Sql.validateSeedSource")(function* (source, target) {
    const from = yield* checkpointMember(source);
    const to = yield* checkpointMember(target);
    yield* requireStreamingSeedSource(source.plan, from.target, to.target);
  }),
  seed: Effect.fn("Sql.checkpointLogicalSeed")(
    function* (input) {
      const member = yield* checkpointMember(input);
      if (member.kind === "sqlite")
        return yield* recoveryUnavailable(
          input.service,
          "SQLite files have no db:seed --from-path workflow.",
          "Create an app checkpoint and seed the worktree from that checkpoint instead.",
        );
      const provider = yield* RuntimeProvider;
      yield* withParticipantAccess(
        runParticipantCommand(
          { action: "seed", service: input.service, fromPath: input.sourceRoot },
          { ...input, provider, target: member.target },
        ),
      );
    },
    (effect, { service }) => effect.pipe(mapFailures((cause) => checkpointSqlFailure(service, cause))),
  ),
};
