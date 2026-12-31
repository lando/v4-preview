import { listCheckpoints, publishCheckpoint, withCheckpointCapture } from "@lando/data-mover/checkpoints";
import { gitHeadInfo } from "@lando/git/worktrees";
import {
  annotateFailureContext,
  causeRemediation,
  failureOutcomeFromCause,
  mapFailureCause,
  mapFailures,
} from "@lando/sdk/command-result";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import type { SnapshotParticipant } from "@lando/sdk/plugins";
import { type AppCheckpointInfo, type SnapshotHandle, planAppIdentity, planDataId } from "@lando/sdk/schema";
import { DataMover } from "@lando/sdk/services";
import { DateTime, Effect, Exit, Result } from "effect";
import { mergeFailure, runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { makeEngineGitHost } from "../services/git-host.ts";
import type { LockedCheckpoint } from "./checkpoint-context.ts";
import { assertQuietCheckpointVolumes } from "./checkpoint-observation.ts";
import { withCheckpointSuspension } from "./checkpoint-runtime.ts";
import {
  type CheckpointStore,
  checkpointHolders,
  checkpointSqliteTargets,
  sqlParticipant,
} from "./checkpoint-stores.ts";

type Capture = {
  readonly stores: readonly CheckpointStore[];
  readonly label?: string;
  readonly note?: string;
};

type ManualCapture = Capture & { readonly selection: "all-eligible" | "explicit" };

export type DatabaseCapture = {
  readonly entry: CheckpointStore;
  readonly prepare: ReturnType<SnapshotParticipant["prepareCapture"]>;
};

type CapturePreparation = {
  readonly databases: readonly DatabaseCapture[];
  readonly onPublished: (checkpoint: AppCheckpointInfo) => void;
} & (
  | (ManualCapture & { readonly recoveryReason: "manual" })
  | (Capture & { readonly recoveryReason: "pre-restore"; readonly selection: "checkpoint" | "filtered" })
);

const captureError = (message: string, cause?: unknown) =>
  new AppCheckpointConflictError({
    reason: "checkpoint-capture",
    message,
    remediation:
      causeRemediation(cause) ??
      "Check the selected stores and available storage, then retry checkpoint capture.",
    ...(cause === undefined ? {} : { cause }),
  });

export const prepareCheckpointCapture = Effect.fn("AppCheckpoint.prepareCapture")(function* (
  { plan }: LockedCheckpoint,
  { databases, ...input }: CapturePreparation,
) {
  const host = yield* Effect.result(makeEngineGitHost());
  const git = Result.isSuccess(host) ? yield* gitHeadInfo(host.success, plan.root) : undefined;
  const prepared = yield* Effect.forEach(databases, ({ entry, prepare }) =>
    prepare.pipe(
      mapFailures((cause) =>
        input.recoveryReason === "manual" && entry.kind === "sqlite"
          ? cause
          : captureError(`Could not prepare ${entry.store} for ${entry.service}.`, cause),
      ),
      Effect.map((capture) => ({ entry, capture })),
    ),
  );
  return { ...input, git, prepared };
});

export const captureManualCheckpoint = Effect.fn("AppCheckpoint.manual")(function* (
  locked: LockedCheckpoint,
  input: ManualCapture,
) {
  yield* locked.settle.pipe(mapFailures((cause) => captureError(cause.message, cause)));
  let publishedId: string | undefined;
  const databases: DatabaseCapture[] = [];
  let participant: SnapshotParticipant | undefined;
  for (const entry of input.stores) {
    if (entry.kind === "volume") continue;
    participant ??= yield* sqlParticipant();
    const { service, store } = entry;
    databases.push({ entry, prepare: participant.prepareCapture({ plan: locked.plan, service, store }) });
  }
  const prepared = yield* prepareCheckpointCapture(locked, {
    ...input,
    databases,
    recoveryReason: "manual",
    onPublished: ({ id }) => {
      publishedId = id;
    },
  });
  const names = new Set(locked.volumes.map(({ ref }) => ref.store));
  const write = withCheckpointSuspension(locked, ({ suspend, verifyQuiet }) =>
    Effect.gen(function* () {
      yield* suspend(checkpointHolders(input.stores));
      const quiet = verifyQuiet.pipe(Effect.andThen(assertQuietCheckpointVolumes(locked, names)));
      return yield* captureCheckpoint(locked, prepared, quiet);
    }),
  );
  const capture = Effect.uninterruptibleMask((interruptible) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(interruptible(write));
      const checkpointId = publishedId;
      if (Exit.isSuccess(result) || checkpointId === undefined) return yield* result;
      // If publication was interrupted, the primary restart failure has the cleanup role.
      const primary = failureOutcomeFromCause(result.cause).error;
      const failure = mapFailureCause(result.cause, (cause, role) =>
        cause === primary && role !== "rollback"
          ? new AppCheckpointConflictError({
              checkpointId,
              reason: "resume-failed",
              message: `Checkpoint ${checkpointId} was saved, but not every service resumed and became ready.`,
              remediation: "Fix the service and run `lando start`. You don't need another checkpoint.",
              cause,
            })
          : cause,
      );
      return yield* Effect.failCause(annotateFailureContext(failure, { checkpointId }));
    }),
  );
  const sqlite = checkpointSqliteTargets(locked.plan, input.stores);
  return yield* sqlite.length > 0 && participant !== undefined
    ? participant.withCaptureLocks(sqlite, capture)
    : capture;
});

export const captureCheckpoint = Effect.fn("AppCheckpoint.capture")(function* <E, R>(
  locked: LockedCheckpoint,
  input: Effect.Success<ReturnType<typeof prepareCheckpointCapture>>,
  quiet: Effect.Effect<void, E, R>,
) {
  const { plan } = locked;
  const mover = yield* DataMover;
  const owner = planAppIdentity(plan);
  const dataName = planDataId(plan);
  const id = crypto.randomUUID();
  const createdAt = yield* DateTime.now;
  const { git } = input;
  const handles = new Map<string, SnapshotHandle>();
  const generic = input.stores.filter(({ kind }) => kind === "volume");
  let publishAttempted = false;
  const save = Effect.fnUntraced(function* <Failure, Services>(
    entry: CheckpointStore,
    capture: (onCommit: (handle: SnapshotHandle) => void) => Effect.Effect<SnapshotHandle, Failure, Services>,
  ) {
    const key = (handle: SnapshotHandle) => JSON.stringify([handle.store.store, handle.id]);
    const track = (handle: SnapshotHandle) => {
      // Never compensate a handle this app cannot own.
      if (
        handle.ownerKey === owner.ownerKey &&
        handle.store.app === dataName &&
        handle.store.store === entry.store
      )
        handles.set(key(handle), handle);
    };
    const handle = yield* capture(track).pipe(
      mapFailures((cause) => captureError(`Could not capture ${entry.store} for ${entry.service}.`, cause)),
    );
    track(handle);
    if (!handles.has(key(handle)))
      return yield* captureError(`Capture of ${entry.store} did not return a handle for this app and store.`);
    return { service: entry.service, store: entry.store, handle };
  });

  const write = Effect.gen(function* () {
    const database = yield* Effect.forEach(input.prepared, ({ entry, capture }) =>
      quiet.pipe(Effect.andThen(save(entry, capture))),
    );
    const volumes = yield* Effect.forEach(generic, (entry) =>
      Effect.gen(function* () {
        const volume = locked.volumes.find(({ ref }) => ref.store === entry.store);
        if (volume === undefined) return yield* captureError(`No lock owns checkpoint store ${entry.store}.`);
        yield* quiet;
        return yield* save(entry, (onCommit) =>
          Effect.scoped(
            mover.snapshot(
              volume.ref,
              owner.repoGroupKey === undefined ? {} : { repoGroupKey: owner.repoGroupKey },
              onCommit,
            ),
          ),
        );
      }),
    );
    const [first, ...rest] = [...database, ...volumes];
    if (first === undefined) return yield* captureError("A checkpoint must contain at least one member.");
    const checkpoint = {
      id,
      owner,
      dataName,
      createdAt,
      recoveryReason: input.recoveryReason,
      selection: input.selection,
      members: [first, ...rest],
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.note === undefined ? {} : { note: input.note }),
      ...(git === undefined ? {} : { git }),
    } satisfies AppCheckpointInfo;
    yield* quiet;
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        publishAttempted = true;
        const saved = yield* publishCheckpoint(checkpoint);
        // A pending interrupt can prevent the caller from receiving the return value.
        input.onPublished(saved);
        return saved;
      }),
    );
  });

  const rollback = Effect.gen(function* () {
    if (publishAttempted && (yield* listCheckpoints(owner)).some((checkpoint) => checkpoint.id === id))
      return;
    yield* runAllAndMergeFailures(
      [...handles.values()].map((handle) =>
        mover.removeSnapshot(handle).pipe(Effect.catchTag("SnapshotNotFoundError", () => Effect.void)),
      ),
    );
  });
  return yield* Effect.uninterruptibleMask((interruptible) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(interruptible(write));
      if (Exit.isSuccess(result)) return result.value;
      const cleanup = yield* Effect.exit(rollback);
      return yield* Effect.failCause(
        Exit.isFailure(cleanup) ? mergeFailure(result.cause, cleanup.cause, "rollback") : result.cause,
      );
    }),
  ).pipe(withCheckpointCapture(owner));
});
