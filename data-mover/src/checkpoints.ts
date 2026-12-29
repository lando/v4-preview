import { mapFailures } from "@lando/sdk/command-result";
import { AppCheckpointConflictError, AppCheckpointNotFoundError } from "@lando/sdk/errors";
import { AppCheckpointInfo, type AppIdentity, type SnapshotHandle } from "@lando/sdk/schema";
import { DataMover, PathsService, StateStore } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import {
  advanceCheckpointEntry,
  changedCheckpoint,
  checkpointEntry,
  checkpointOwnerDirectory,
  liveCheckpointRefs,
  sameCheckpoint,
} from "./checkpoint-store.ts";
import { preflightSnapshotRemovals, requireCheckpointPayload } from "./checkpoint-verify.ts";
import {
  type SnapshotPersistence,
  findSnapshotInfo,
  openSnapshot,
  readSnapshotDirectory,
} from "./snapshot-catalog.ts";
import { type SnapshotLocks, withCheckpointCapture, withSnapshotLocks } from "./snapshot-lock.ts";
import { stateFailure } from "./snapshot-paths.ts";

export { admitMemberOn, requireCheckpointNotRetiring, verifyCheckpointMember } from "./checkpoint-verify.ts";
export { preflightSnapshotRemovals, withCheckpointCapture };

const persistence = Effect.gen(function* () {
  return { paths: yield* PathsService, stateStore: yield* StateStore };
});

const entries = Effect.fnUntraced(function* (
  access: SnapshotPersistence,
  owner: AppIdentity,
  kind: "manifest" | "retirement",
) {
  const suffix = kind === "manifest" ? ".json" : ".removing.json";
  const directory = yield* checkpointOwnerDirectory(access, owner);
  const records: AppCheckpointInfo[] = [];
  for (const { name } of yield* readSnapshotDirectory(directory)) {
    if (!name.endsWith(suffix) || (kind === "manifest" && name.endsWith(".removing.json"))) continue;
    const entry = yield* checkpointEntry(access, { owner, id: name.slice(0, -suffix.length) }, kind);
    const record = yield* entry.read;
    if (record !== null) records.push(record);
  }
  return records;
});

export const listCheckpoints = Effect.fn("DataMover.listCheckpoints")(function* (owner: AppIdentity) {
  const access = yield* persistence;
  return (yield* entries(access, owner, "manifest")).toSorted(
    (left, right) =>
      DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt) ||
      left.id.localeCompare(right.id),
  );
});

export const listCheckpointRetirements = Effect.fn("DataMover.listCheckpointRetirements")(function* (
  owner: AppIdentity,
) {
  return yield* entries(yield* persistence, owner, "retirement");
});

export const resolveCheckpoint = Effect.fn("DataMover.resolveCheckpoint")(function* (
  owner: AppIdentity,
  reference: string,
) {
  const checkpoints = yield* listCheckpoints(owner);
  const exact = checkpoints.find(({ id }) => id === reference);
  if (exact !== undefined) return exact;
  const matches = checkpoints.filter(({ label }) => label === reference);
  if (matches.length > 1)
    return yield* new AppCheckpointConflictError({
      message: `Checkpoint label ${reference} matches more than one checkpoint.`,
      reason: "ambiguous-label",
      remediation: "List the app's checkpoints and use an exact checkpoint ID.",
    });
  if (matches[0] !== undefined) return matches[0];
  return yield* new AppCheckpointNotFoundError({
    message: `Checkpoint ${reference} was not found for this app.`,
    remediation: "List the app's checkpoints and use an exact ID or unique label.",
  });
});

/** A pending retirement can be selected only by its exact ID, never by its former label. */
export const resolveCheckpointRemoval = Effect.fn("DataMover.resolveCheckpointRemoval")(function* (
  owner: AppIdentity,
  reference: string,
) {
  if (Schema.is(AppCheckpointInfo.fields.id)(reference)) {
    const retirement = yield* checkpointEntry(yield* persistence, { owner, id: reference }, "retirement");
    const pending = yield* retirement.read;
    if (pending !== null) return pending;
  }
  return yield* resolveCheckpoint(owner, reference);
});

const writePin = Effect.fnUntraced(function* (
  access: SnapshotPersistence,
  locks: SnapshotLocks,
  request: { readonly handle: SnapshotHandle; readonly id: string; readonly add: boolean },
) {
  const { handle, id, add } = request;
  if (!locks.holds(handle))
    return yield* Effect.fail(stateFailure("checkpoint-pin", "The snapshot lock was not acquired."));
  const bucket = yield* openSnapshot(access, handle);
  yield* bucket
    .mutate(
      Effect.fnUntraced(function* (current) {
        const result = undefined;
        if (current === null) return { _tag: "Keep", result } as const;
        const { checkpointRefs, ...snapshot } = current;
        const refs = add
          ? [...new Set([...(yield* liveCheckpointRefs(access, current)), id])]
          : (checkpointRefs?.filter((ref) => ref !== id) ?? []);
        if (
          refs.length === (checkpointRefs?.length ?? 0) &&
          refs.every((ref, index) => ref === checkpointRefs?.[index])
        )
          return { _tag: "Keep", result } as const;
        return {
          _tag: "Set",
          value: refs.length === 0 ? snapshot : { ...snapshot, checkpointRefs: refs },
          result,
        } as const;
      }),
    )
    .pipe(
      mapFailures((cause) =>
        cause._tag === "DataTransferError" ? cause : stateFailure("checkpoint-pin", cause),
      ),
    );
});

/** The caller holds the owner app mutation lock. All members are locked together through commit. */
export const publishCheckpoint = Effect.fn("DataMover.publishCheckpoint")(function* (
  checkpoint: AppCheckpointInfo,
) {
  const access = yield* persistence;
  if (!Schema.is(AppCheckpointInfo)(checkpoint)) return yield* changedCheckpoint(checkpoint);
  const entry = yield* checkpointEntry(access, checkpoint);
  const existing = yield* entry.read;
  if (existing !== null) {
    const { archiveBytes } = existing;
    const retry = archiveBytes === undefined ? checkpoint : { archiveBytes, ...checkpoint };
    if (!sameCheckpoint(existing, retry)) return yield* changedCheckpoint(checkpoint);
    return existing;
  }
  const pending = yield* (yield* checkpointEntry(access, checkpoint, "retirement")).read;
  if (pending !== null) return yield* changedCheckpoint(checkpoint);
  const handles = checkpoint.members.map(({ handle }) => handle);
  return yield* withSnapshotLocks(access.stateStore, handles, (locks) => {
    const attemptedPins: SnapshotHandle[] = [];
    return Effect.gen(function* () {
      let archiveBytes: number | undefined = 0;
      for (const handle of handles) {
        const snapshot = yield* findSnapshotInfo(access, handle);
        if (snapshot.owner.appRoot !== checkpoint.owner.appRoot) return yield* changedCheckpoint(checkpoint);
        yield* requireCheckpointPayload(access.paths, checkpoint.id, snapshot);
        if (archiveBytes !== undefined)
          archiveBytes = snapshot.native === undefined ? archiveBytes + snapshot.sizeBytes : undefined;
        attemptedPins.push(handle);
        yield* writePin(access, locks, { handle, id: checkpoint.id, add: true });
      }
      if (!Number.isSafeInteger(archiveBytes)) archiveBytes = undefined;
      if (checkpoint.archiveBytes !== undefined && checkpoint.archiveBytes !== archiveBytes)
        return yield* changedCheckpoint(checkpoint);
      const manifest = archiveBytes === undefined ? checkpoint : { ...checkpoint, archiveBytes };
      yield* advanceCheckpointEntry(entry.bucket, "publish", manifest).pipe(
        Effect.catch((failure) =>
          entry.read.pipe(
            Effect.flatMap((visible) =>
              visible !== null && sameCheckpoint(visible, manifest) ? Effect.void : Effect.fail(failure),
            ),
          ),
        ),
      );
      return manifest;
    }).pipe(
      Effect.onError(() =>
        // On an indeterminate manifest write, leave the pins alone. Removal answers this same
        // question under the member lock and fails closed if the catalog is unreadable.
        entry.read.pipe(
          Effect.flatMap((record) =>
            record === null
              ? Effect.forEach(
                  attemptedPins,
                  (handle) =>
                    writePin(access, locks, { handle, id: checkpoint.id, add: false }).pipe(Effect.ignore),
                  { discard: true },
                )
              : Effect.void,
          ),
          Effect.ignore,
        ),
      ),
    );
  }).pipe(withCheckpointCapture(checkpoint.owner));
});

/** The caller holds the owner app mutation lock while removing the exact confirmed manifest. */
export const deleteCheckpoint = Effect.fn("DataMover.deleteCheckpoint")(function* (
  checkpoint: AppCheckpointInfo,
  removal?: {
    readonly resume: boolean;
    readonly onRetired: (id: string) => void;
    readonly onComplete: (id: string) => void;
  },
) {
  const access = yield* persistence;
  const mover = yield* DataMover;
  const entry = yield* checkpointEntry(access, checkpoint);
  const retirement = yield* checkpointEntry(access, checkpoint, "retirement");
  const current = yield* entry.read;
  const pending = yield* retirement.read;
  // Another command can finish a frozen retirement while prune waits for confirmation.
  if (removal?.resume && pending === null && current === null) return;
  if (
    (pending === null && (current === null || removal?.resume)) ||
    [current, pending].some((record) => record !== null && !sameCheckpoint(record, checkpoint))
  )
    return yield* changedCheckpoint(checkpoint);
  yield* preflightSnapshotRemovals({ checkpoint, retired: current === null });
  // Record each local commit before cancellation can hide it. Provider cleanup stays interruptible.
  yield* advanceCheckpointEntry(retirement.bucket, "remember", checkpoint).pipe(
    Effect.tap(() => Effect.sync(() => removal?.onRetired(checkpoint.id))),
    Effect.uninterruptible,
  );
  yield* advanceCheckpointEntry(entry.bucket, "remove", checkpoint).pipe(Effect.uninterruptible);
  for (const { handle } of checkpoint.members) {
    yield* mover.removeSnapshot(handle).pipe(
      Effect.catchTag("SnapshotNotFoundError", () => Effect.void),
      Effect.catchTag("DataTransferError", (error) =>
        error.operation === "remove-checkpoint-member" ? Effect.void : Effect.fail(error),
      ),
    );
  }
  yield* advanceCheckpointEntry(retirement.bucket, "complete", checkpoint).pipe(
    Effect.tap(() => Effect.sync(() => removal?.onComplete(checkpoint.id))),
    Effect.uninterruptible,
  );
});

export const hasCheckpointsToPurge = Effect.fn("DataMover.hasCheckpointsToPurge")(function* (
  owner: AppIdentity,
) {
  const directory = yield* checkpointOwnerDirectory(yield* persistence, owner);
  return (yield* readSnapshotDirectory(directory)).some(({ name }) => name.endsWith(".json"));
});

export const readCheckpointsToPurge = Effect.fn("DataMover.readCheckpointsToPurge")(function* (
  owner: AppIdentity,
) {
  const access = yield* persistence;
  const manifests = yield* entries(access, owner, "manifest");
  const retirements = yield* entries(access, owner, "retirement");
  return { manifests, retirements };
});

/** Retire manifests before the enclosing owner purge removes their snapshots. */
export const purgeCheckpointManifests = Effect.fn("DataMover.purgeCheckpointManifests")(function* (
  owner: AppIdentity,
) {
  const access = yield* persistence;
  const { manifests, retirements } = yield* readCheckpointsToPurge(owner);
  for (const record of manifests) {
    const { bucket } = yield* checkpointEntry(access, record);
    yield* advanceCheckpointEntry(bucket, "remove", record);
  }
  for (const record of retirements) {
    const { bucket } = yield* checkpointEntry(access, record, "retirement");
    yield* advanceCheckpointEntry(bucket, "complete", record);
  }
  return manifests.length > 0 || retirements.length > 0;
});
