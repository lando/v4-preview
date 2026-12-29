import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, type SnapshotNotFoundError, VolumeOperationError } from "@lando/sdk/errors";
import {
  ProviderId,
  type PrunePolicy,
  type SnapshotHandle,
  snapshotHandle,
  snapshotInPruneBucket,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Context, DateTime, Effect } from "effect";
import { liveCheckpointRefs } from "./checkpoint-store.ts";
import {
  type SnapshotPersistence,
  findSnapshotInfo,
  forSnapshotRetention,
  listSnapshotInfos,
  openSnapshot,
  removeEmptySnapshotDirectories,
  removeSnapshotArchive,
} from "./snapshot-catalog.ts";
import { withSnapshotLocks } from "./snapshot-lock.ts";
import { snapshotArchivePath, stateFailure } from "./snapshot-paths.ts";

export { forSnapshotRetention };

/** Destroy has already observed this snapshot's recording provider running. */
export const PreparedSnapshotOwner = Context.Reference<string | undefined>(
  "@lando/data-mover/PreparedSnapshotOwner",
  { defaultValue: () => undefined },
);

type SelectedProvider = Effect.Effect<RuntimeProviderShape, DataTransferError>;
type RemovalError = DataTransferError | SnapshotNotFoundError;
type Prune = { readonly prune: true };

export function removeCatalogSnapshot(
  persistence: SnapshotPersistence,
  selectedProvider: SelectedProvider,
  handle: SnapshotHandle,
): Effect.Effect<void, RemovalError>;
export function removeCatalogSnapshot(
  persistence: SnapshotPersistence,
  selectedProvider: SelectedProvider,
  handle: SnapshotHandle,
  policy: Prune,
): Effect.Effect<boolean, RemovalError>;
export function removeCatalogSnapshot(
  persistence: SnapshotPersistence,
  selectedProvider: SelectedProvider,
  handle: SnapshotHandle,
  policy?: Prune,
) {
  const remove = withSnapshotLocks(persistence.stateStore, [handle], () =>
    Effect.gen(function* () {
      const info = yield* findSnapshotInfo(persistence, handle);
      const refs = yield* liveCheckpointRefs(persistence, info);
      const bucket = yield* openSnapshot(persistence, handle);
      if (refs.length > 0) {
        // Retiring one of several checkpoints prunes only its stale pin, not the shared archive.
        if (refs.length !== info.checkpointRefs?.length)
          yield* bucket
            .mutate(() =>
              Effect.succeed({
                _tag: "Set",
                value: { ...info, checkpointRefs: refs },
                result: undefined,
              }),
            )
            .pipe(mapFailures((cause) => stateFailure("checkpoint-unpin", cause)));
        if (policy?.prune) return false;
        return yield* Effect.fail(
          new DataTransferError({
            message: `Snapshot ${info.id} is referenced by app checkpoints.`,
            operation: "remove-checkpoint-member",
            remediation: "Remove the referencing app checkpoints before deleting this snapshot.",
          }),
        );
      }
      const archive = yield* snapshotArchivePath(persistence.paths, info);
      if (info.native !== undefined) {
        let native = info.native;
        const recordingId = native.provider;
        const failure = (cause: unknown) =>
          new DataTransferError({
            message: `Provider ${recordingId} could not remove snapshot ${info.id}.`,
            operation: "removeVolumeSnapshot",
            cause,
            remediation:
              cause instanceof VolumeOperationError
                ? `The snapshot remains catalogued. ${cause.remediation}`
                : `Make the recording provider ${recordingId} available and retry; the snapshot remains catalogued.`,
          });
        const recording = yield* (
          persistence.providerRegistry?.select(ProviderId.make(recordingId)) ?? selectedProvider
        ).pipe(mapFailures(failure));
        if (recording.id !== recordingId)
          return yield* Effect.fail(failure("The recording provider is unavailable."));
        let runtimeReady = (yield* PreparedSnapshotOwner) === recordingId;
        if (recordingId === "lando" && native.engine === undefined) {
          if (!recording.inspectVolumeSnapshot)
            return yield* Effect.fail(failure("The recording provider cannot verify legacy snapshots."));
          if (!runtimeReady && recording.ensureReady) {
            yield* recording.ensureReady.pipe(mapFailures(failure));
            runtimeReady = true;
          }
          const observed = yield* recording.inspectVolumeSnapshot(native).pipe(mapFailures(failure));
          if (observed.status !== "present")
            return yield* Effect.fail(failure("The original snapshot engine could not be established."));
          native = { ...native, engine: observed.engine };
          // A retry after an interrupted DELETE can prove absence only on this engine.
          yield* bucket
            .set({ ...info, native })
            .pipe(mapFailures((cause) => stateFailure("bind-snapshot", cause)));
        }
        yield* Effect.scoped(
          recording.removeVolumeSnapshot(native, runtimeReady ? { startRuntime: false } : undefined),
        ).pipe(mapFailures(failure));
      }
      yield* removeSnapshotArchive(archive);
      yield* bucket.remove.pipe(mapFailures((cause) => stateFailure("remove-sidecar", cause)));
      yield* removeEmptySnapshotDirectories(persistence, info);
      return true;
    }),
  );
  return policy?.prune
    ? remove.pipe(Effect.catchTag("SnapshotNotFoundError", () => Effect.succeed(false)))
    : remove.pipe(Effect.asVoid);
}

export const pruneCatalogSnapshots = Effect.fn("DataMover.pruneSnapshots")(function* (
  persistence: SnapshotPersistence,
  selectedProvider: SelectedProvider,
  policy: PrunePolicy,
) {
  const infos = yield* listSnapshotInfos(persistence, policy.filter ?? {}).pipe(forSnapshotRetention);
  if (policy.keepLatest === undefined) return [];
  const retained = new Set(policy.retainSnapshotIds?.map(String));
  const candidates = infos
    .filter((info) => snapshotInPruneBucket(info, policy.recovery === true, policy.includeUpgrade))
    .sort(
      (left, right) =>
        Number(retained.has(right.id)) - Number(retained.has(left.id)) ||
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    )
    .slice(policy.keepLatest);
  const removed: string[] = [];
  for (const info of candidates)
    if (yield* removeCatalogSnapshot(persistence, selectedProvider, snapshotHandle(info), { prune: true }))
      removed.push(info.id);
  return removed;
});
