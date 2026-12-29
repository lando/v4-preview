import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { DataTransferError, StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import { ProviderId, type SnapshotHandle } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import {
  type SnapshotPersistence,
  findSnapshotInfo,
  openSnapshot,
  removeEmptySnapshotDirectories,
  removeSnapshotArchive,
} from "./snapshot-catalog.ts";
import { snapshotArchivePath, snapshotPaths, stateFailure } from "./snapshot-paths.ts";

/** Destroy has already observed this snapshot's recording provider running. */
export const PreparedSnapshotOwner = Context.Reference<string | undefined>(
  "@lando/data-mover/PreparedSnapshotOwner",
  { defaultValue: () => undefined },
);

export const removeCatalogSnapshot = Effect.fn("DataMover.removeCatalogSnapshot")(function* (
  persistence: SnapshotPersistence,
  selectedProvider: Effect.Effect<RuntimeProviderShape, DataTransferError>,
  handle: SnapshotHandle,
) {
  yield* snapshotPaths(persistence.paths, handle);
  yield* persistence.stateStore
    .withLock(
      sha256Hex(JSON.stringify(["snapshot", handle.ownerKey, handle.id])),
      Effect.gen(function* () {
        const info = yield* findSnapshotInfo(persistence, handle);
        const archive = yield* snapshotArchivePath(persistence.paths, info);
        const bucket = yield* openSnapshot(persistence, handle);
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
      }),
    )
    .pipe(mapFailures((cause) => (cause instanceof StateStoreError ? stateFailure("lock", cause) : cause)));
});
