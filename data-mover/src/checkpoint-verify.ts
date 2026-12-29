import { stat } from "node:fs/promises";
import { mapFailures } from "@lando/sdk/command-result";
import {
  AppCheckpointConflictError,
  AppCheckpointRestoreError,
  DataTransferError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppCheckpointInfo,
  ProviderId,
  type SnapshotHandle,
  type SnapshotInfo,
  VolumeSnapshotInspection,
  type VolumeSnapshotRef,
  snapshotHandle,
} from "@lando/sdk/schema";
import {
  DataMover,
  PathsService,
  type ProviderError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import {
  checkpointEntry,
  liveCheckpointRefs,
  sameCheckpoint,
  sameSnapshotHandle,
} from "./checkpoint-store.ts";
import {
  type SnapshotPersistence,
  findSnapshotInfo,
  openSnapshot,
  readSnapshot,
} from "./snapshot-catalog.ts";
import { withSnapshotLocks } from "./snapshot-lock.ts";
import { snapshotArchivePath, stateFailure } from "./snapshot-paths.ts";

const remediation = (cause: unknown, fallback: string) =>
  cause instanceof VolumeOperationError || cause instanceof DataTransferError ? cause.remediation : fallback;

const failure = (checkpoint: AppCheckpointInfo, handle: SnapshotHandle, cause: unknown) =>
  new AppCheckpointRestoreError({
    checkpointId: checkpoint.id,
    message: `Cannot verify checkpoint ${checkpoint.id} member ${handle.id}.`,
    reason: "member-integrity",
    cause,
    remediation: remediation(
      cause,
      "Use a checkpoint whose original snapshot artifacts and sidecars are intact.",
    ),
  });

type PrepareRecordingProvider = (provider: RuntimeProviderShape) => Effect.Effect<void, ProviderError>;
type NativeProvider = {
  readonly provider: RuntimeProviderShape;
  readonly prepare: Effect.Effect<void, ProviderError>;
};
type SelectNative<E, R> = (native: VolumeSnapshotRef) => Effect.Effect<NativeProvider, E, R>;
type Removal =
  | { readonly checkpoint: AppCheckpointInfo; readonly retired: boolean }
  | {
      readonly snapshots: readonly SnapshotInfo[];
      readonly checkpointRoots: readonly AbsolutePath[];
      readonly prepare: PrepareRecordingProvider;
    };

const recordingProvider = (prepare?: PrepareRecordingProvider) =>
  Effect.fnUntraced(function* (native: VolumeSnapshotRef) {
    const provider = yield* (yield* RuntimeProviderRegistry).select(ProviderId.make(native.provider));
    return { provider, prepare: prepare?.(provider) ?? Effect.void };
  });
const selectRecording = recordingProvider();

const nativeEvidence = Effect.fnUntraced(function* <E, R>(
  info: SnapshotInfo,
  native: VolumeSnapshotRef,
  select: SelectNative<E, R>,
) {
  if (native.digest !== info.digest || native.sizeBytes !== info.sizeBytes) return;
  const { provider, prepare } = yield* select(native);
  if (provider.id !== native.provider) return;
  if (provider.inspectVolumeSnapshot) {
    yield* prepare;
    const observed = yield* provider.inspectVolumeSnapshot(native);
    if (!Schema.is(VolumeSnapshotInspection)(observed)) return;
    if (native.engine && observed.engine.fingerprint !== native.engine.fingerprint) return;
    return observed;
  }
  // A listing can prove presence for an unbound third-party artifact, never engine identity or absence.
  if (native.engine || native.provider === "lando" || !provider.listVolumeSnapshots) return;
  yield* prepare;
  const artifacts = yield* provider.listVolumeSnapshots();
  const listed = artifacts.some(
    ({ ref }) =>
      ref.provider === native.provider &&
      ref.engine === undefined &&
      ref.id === native.id &&
      ref.format === native.format &&
      ref.digest === native.digest &&
      ref.sizeBytes === native.sizeBytes,
  );
  if (listed) return { status: "present", engine: undefined } as const;
});

const nativeMatches = <E, R>(info: SnapshotInfo, native: VolumeSnapshotRef, select: SelectNative<E, R>) =>
  nativeEvidence(info, native, select).pipe(Effect.map((observed) => observed?.status === "present"));

/** Run under the app lock, before retiring any manifest. Removal still rechecks the recorded ref. */
export const preflightSnapshotRemovals = Effect.fn("DataMover.preflightSnapshotRemovals")(function* (
  removal: Removal,
) {
  const purge = "snapshots" in removal;
  const handles = purge
    ? removal.snapshots.filter((info) => info.native !== undefined).map(snapshotHandle)
    : removal.checkpoint.members.map(({ handle }) => handle);
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  const mover = yield* DataMover;
  const prepared = new Set<string>();
  const prepareOnce = Effect.fnUntraced(function* (provider: RuntimeProviderShape) {
    if (prepared.has(provider.id)) return;
    yield* purge ? removal.prepare(provider) : (provider.ensureReady ?? Effect.void);
    prepared.add(provider.id);
  });
  const select = recordingProvider(prepareOnce);
  for (const handle of handles) {
    yield* withSnapshotLocks(access.stateStore, [handle], () =>
      Effect.gen(function* () {
        const stored = yield* readSnapshot(access, handle);
        // Purge also covers snapshots listed by a mover with its own catalog. Don't recreate a
        // vanished sidecar from an earlier listing, or relist anything during journal recovery.
        let info = stored;
        if (!info && purge) {
          const listed = yield* mover.listSnapshots({ ownerKey: handle.ownerKey, id: handle.id });
          info = listed.find((entry) => sameSnapshotHandle(snapshotHandle(entry), handle));
        }
        if (info?.native === undefined) return;
        const { native } = info;
        const fail = (cause: unknown) =>
          new DataTransferError({
            operation: "inspectVolumeSnapshot",
            message: `Cannot verify snapshot ${info.id} on its recording provider ${native.provider}.`,
            remediation: remediation(
              cause,
              "Reconnect the original engine and check the saved snapshot image before retrying.",
            ),
            cause,
          });
        if (!stored && info.checkpointRefs?.length) return yield* fail("Missing pinned snapshot sidecar.");
        const observed = yield* nativeEvidence(info, native, select).pipe(mapFailures(fail));
        if (!observed) return yield* fail("No matching native snapshot evidence.");
        if (observed.status === "absent") {
          if (!native.engine || (!purge && !removal.retired))
            return yield* fail("The native snapshot is missing.");
          const live = yield* liveCheckpointRefs(access, info);
          if (live.length === 0) return;
          // Only a whole-owner purge retires these manifests before removing the sidecar.
          if (!purge || !removal.checkpointRoots.includes(info.owner.appRoot))
            return yield* fail("A live checkpoint still needs the missing snapshot.");
          for (const id of live) {
            const retirement = yield* checkpointEntry(access, { owner: info.owner, id }, "retirement");
            if ((yield* retirement.read) !== null) return yield* fail("Checkpoint retirement is pending.");
          }
          return;
        }
        if (stored && !native.engine && observed.engine) {
          const bucket = yield* openSnapshot(access, handle);
          yield* bucket
            .set({ ...info, native: { ...native, engine: observed.engine } })
            .pipe(mapFailures((cause) => stateFailure("bind-snapshot", cause)));
        }
      }),
    );
  }
});

/** Check the captured payload under its snapshot lock, before pinning it in a manifest. */
export const requireCheckpointPayload = Effect.fnUntraced(function* (
  paths: SnapshotPersistence["paths"],
  checkpointId: string,
  info: SnapshotInfo,
) {
  const fail = (cause: unknown) =>
    new AppCheckpointConflictError({
      checkpointId,
      message: `Cannot publish checkpoint ${checkpointId}: snapshot ${info.id} has no matching payload.`,
      reason: "member-integrity",
      cause,
      remediation: remediation(
        cause,
        "Check the snapshot store and recording provider, then retry checkpoint capture.",
      ),
    });
  const matches =
    info.native === undefined
      ? snapshotArchivePath(paths, info).pipe(
          Effect.flatMap((archive) =>
            Effect.tryPromise({ try: () => stat(archive), catch: (cause) => cause }),
          ),
          Effect.map((file) => file.isFile() && file.size === info.sizeBytes),
        )
      : nativeMatches(info, info.native, selectRecording);
  if (!(yield* matches.pipe(mapFailures(fail))))
    return yield* fail("The native reference or archive type and size do not match the sidecar.");
});

/** A retirement can be journaled before its manifest is removed. Do not finish it during restore. */
export const requireCheckpointNotRetiring = Effect.fn("DataMover.requireCheckpointNotRetiring")(function* (
  checkpoint: AppCheckpointInfo,
) {
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  const retirement = yield* (yield* checkpointEntry(access, checkpoint, "retirement")).read;
  if (retirement !== null)
    return yield* new AppCheckpointRestoreError({
      checkpointId: checkpoint.id,
      reason: "checkpoint-retired",
      message: `Checkpoint ${checkpoint.id} has a pending removal.`,
      remediation: "Retry checkpoint removal by exact ID, or select a different checkpoint to restore.",
    });
});

/** The caller holds the source app mutation lock through verification and use of the member. */
export const verifyMemberOn = Effect.fn("DataMover.verifyCheckpointMember")(function* <E, R>(
  checkpoint: AppCheckpointInfo,
  handle: SnapshotHandle,
  select: SelectNative<E, R>,
) {
  const fail = (cause: unknown) => failure(checkpoint, handle, cause);
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  const manifest = yield* checkpointEntry(access, checkpoint).pipe(mapFailures(fail));
  const entry = yield* manifest.read.pipe(mapFailures(fail));
  if (
    entry === null ||
    !sameCheckpoint(entry, checkpoint) ||
    !entry.members.some((member) => sameSnapshotHandle(member.handle, handle))
  )
    return yield* fail("No matching committed checkpoint member.");
  const info = yield* findSnapshotInfo(access, handle).pipe(mapFailures(fail));
  if (info.owner.appRoot !== checkpoint.owner.appRoot || !info.checkpointRefs?.includes(checkpoint.id))
    return yield* fail("Member sidecar does not pin this checkpoint.");
  if (info.native !== undefined) {
    if (!(yield* nativeMatches(info, info.native, select)))
      return yield* fail("Native artifact does not match its sidecar.");
    return info;
  }
  const archive = yield* snapshotArchivePath(access.paths, info).pipe(mapFailures(fail));
  const matches = yield* Effect.tryPromise({
    try: async (signal) => {
      const sha256 = new Bun.CryptoHasher("sha256");
      let size = 0;
      for await (const bytes of Bun.file(archive).stream()) {
        signal.throwIfAborted();
        size += bytes.byteLength;
        if (size > info.sizeBytes) return false;
        sha256.update(bytes);
      }
      return size === info.sizeBytes && sha256.digest("hex") === info.digest;
    },
    catch: fail,
  });
  if (!matches) return yield* fail("Archive digest or size differs.");
  return info;
});

export const verifyCheckpointMember = (checkpoint: AppCheckpointInfo, handle: SnapshotHandle) =>
  verifyMemberOn(checkpoint, handle, selectRecording).pipe(
    mapFailures((cause) =>
      cause instanceof AppCheckpointRestoreError ? cause : failure(checkpoint, handle, cause),
    ),
  );
