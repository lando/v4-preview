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
import { type SelectNative, nativeEvidence, planNativeProbe } from "./checkpoint-native.ts";
import {
  checkpointEntry,
  liveCheckpointRefs,
  sameCheckpoint,
  sameSnapshotHandle,
} from "./checkpoint-store.ts";
import { recoveryJournal } from "./recovery-journal.ts";
import { verifyRecoveryIntent } from "./recovery-native.ts";
import {
  type SnapshotPersistence,
  SnapshotSidecar,
  findSnapshotInfo,
  hasCheckpointReceipt,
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
const sameSidecar = Schema.toEquivalence(SnapshotSidecar);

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
  const key = (handle: SnapshotHandle) => JSON.stringify([handle.ownerKey, handle.store.store, handle.id]);
  const verified = new Map<string, SnapshotSidecar>();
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
        if (stored) verified.set(key(handle), stored);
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
        if (stored?.nativeRemovalProof) {
          const receipt = yield* hasCheckpointReceipt(access, stored);
          if (!receipt && purge) {
            yield* verifyRecoveryIntent(access, yield* RuntimeProviderRegistry, stored, prepareOnce).pipe(
              mapFailures(fail),
            );
            return;
          }
          if (
            !receipt ||
            (!purge && (!removal.retired || !stored.checkpointRefs?.includes(removal.checkpoint.id))) ||
            (yield* liveCheckpointRefs(access, stored)).length > 0
          )
            return yield* new DataTransferError({
              operation: "inspectVolumeSnapshot",
              message: `Cannot verify the deletion receipt or checkpoint references for snapshot ${info.id}.`,
              remediation:
                "Keep the snapshot record and review its checkpoint references. Reconnecting cannot repair a mismatched receipt or release a live reference.",
            });
          // A purge retires the owner's journals before unlinking sidecars. A retry
          // can have no checkpoint roots left, but cannot skip a pending retirement.
          if (purge && !removal.checkpointRoots.includes(stored.owner.appRoot)) {
            for (const id of stored.checkpointRefs ?? []) {
              const retirement = yield* checkpointEntry(access, { owner: stored.owner, id }, "retirement");
              if ((yield* retirement.read) !== null) return yield* fail("Checkpoint retirement is pending.");
            }
          }
          return;
        }
        const observed = yield* nativeEvidence(info, native, select).pipe(mapFailures(fail));
        if (
          !purge &&
          removal.retired &&
          !native.engine &&
          native.provider !== "lando" &&
          observed?.status !== "present"
        )
          return yield* new DataTransferError({
            operation: "inspectVolumeSnapshot",
            message: `Deletion of snapshot ${info.id} on ${native.provider} is unconfirmed. Checkpoint ${removal.checkpoint.id} removal is pending.`,
            remediation:
              "An empty listing cannot confirm deletion. There is no recorded engine to verify absence. Keep the record and retry only if the original provider can verify the exact image is present.",
          });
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
        // Exact inspection on a non-marker provider can bind a present artifact before deletion.
        // Persist the engine under the member lock so a retry can verify absence there.
        if (stored && !native.engine && observed.engine) {
          const bucket = yield* openSnapshot(access, handle);
          const bound = { ...stored, native: { ...native, engine: observed.engine } };
          yield* bucket
            .mutate((current) =>
              current !== null && sameSidecar(current, stored)
                ? Effect.succeed({ _tag: "Set", value: bound, result: undefined } as const)
                : Effect.fail(stateFailure("verify-sidecar", info.id)),
            )
            .pipe(mapFailures((cause) => stateFailure("bind-snapshot", cause)));
          verified.set(key(handle), bound);
        }
      }),
    );
  }
  return (handle: SnapshotHandle) => verified.get(key(handle));
});

/** Check the captured payload under its snapshot lock, before pinning it in a manifest. */
export const requireCheckpointPayload = Effect.fnUntraced(function* (
  paths: SnapshotPersistence["paths"],
  checkpointId: string,
  info: SnapshotSidecar,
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
  if (info.nativeRemovalProof !== undefined) return yield* fail("Snapshot removal has already started.");
  const matches =
    info.native === undefined
      ? snapshotArchivePath(paths, info).pipe(
          Effect.flatMap((archive) =>
            Effect.tryPromise({ try: () => stat(archive), catch: (cause) => cause }),
          ),
          Effect.map((file) => file.isFile() && file.size === info.sizeBytes),
        )
      : nativeEvidence(info, info.native, selectRecording).pipe(
          Effect.map((observed) => observed?.status === "present"),
        );
  if (!(yield* matches.pipe(mapFailures(fail))))
    return yield* fail("The native reference or archive type and size do not match the sidecar.");
});

/** A retirement can be journaled before its manifest is removed. Do not finish it during restore. */
export const requireCheckpointNotRetiring = Effect.fn("DataMover.requireCheckpointNotRetiring")(function* (
  checkpoint: AppCheckpointInfo,
) {
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  const retirement = yield* (yield* checkpointEntry(access, checkpoint, "retirement")).read;
  const { pins } = yield* recoveryJournal(access, checkpoint.owner.ownerKey);
  if (retirement !== null || pins.has(checkpoint.id))
    return yield* new AppCheckpointRestoreError({
      checkpointId: checkpoint.id,
      reason: "checkpoint-retired",
      message: pins.has(checkpoint.id)
        ? `Checkpoint ${checkpoint.id} is held after an interrupted apps:gc cleanup.`
        : `Checkpoint ${checkpoint.id} has a pending removal.`,
      remediation: pins.has(checkpoint.id)
        ? "Review the remaining backups with `lando apps:gc` or select a different checkpoint to restore."
        : "Retry checkpoint removal by exact ID, or select a different checkpoint to restore.",
    });
});

/** Hold the source app mutation lock through planning, running `verify`, and using its snapshot. */
export const admitMemberOn = Effect.fn("DataMover.admitMemberOn")(function* <E, R>(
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
    const mismatch = () => fail("Native artifact does not match its sidecar.");
    const probe = yield* mapFailures(planNativeProbe(info, info.native, select), (cause) =>
      cause instanceof VolumeOperationError ? fail(cause) : cause,
    );
    if (!probe) return yield* mismatch();
    const verify = Effect.gen(function* () {
      const observed = yield* probe;
      if (observed?.status !== "present") return yield* mismatch();
      return info;
    });
    return { metadata: info.metadata, verify };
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
  return { metadata: info.metadata, verify: Effect.succeed(info) };
});

export const verifyCheckpointMember = (checkpoint: AppCheckpointInfo, handle: SnapshotHandle) =>
  admitMemberOn(checkpoint, handle, selectRecording).pipe(
    Effect.flatMap(({ verify }) => verify),
    mapFailures((cause) =>
      cause instanceof AppCheckpointRestoreError ? cause : failure(checkpoint, handle, cause),
    ),
  );
