import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, type SnapshotNotFoundError, VolumeOperationError } from "@lando/sdk/errors";
import {
  ProviderId,
  type PrunePolicy,
  type SnapshotHandle,
  type VolumeSnapshotRef,
  snapshotHandle,
  snapshotInPruneBucket,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Context, DateTime, Effect, Schema } from "effect";
import { nativeEvidence } from "./checkpoint-native.ts";
import { liveCheckpointRefs } from "./checkpoint-store.ts";
import { recoveryJournal } from "./recovery-journal.ts";
import { verifyRecoveryIntent } from "./recovery-native.ts";
import { archiveEvidence } from "./recovery-owner.ts";
import {
  ExpectedSnapshotSidecar,
  type SnapshotPersistence,
  SnapshotSidecar,
  checkpointReceipt,
  findSnapshotInfo,
  hasCheckpointReceipt,
  listSnapshotInfos,
  openSnapshot,
  pendingNativeRemoval,
  removeEmptySnapshotDirectories,
  removeSnapshotArchive,
  unboundCheckpointMember,
} from "./snapshot-catalog.ts";
import { type SnapshotLocks, withSnapshotLocks } from "./snapshot-lock.ts";
import { snapshotArchivePath, stateFailure } from "./snapshot-paths.ts";
import { forSnapshotRetention } from "./snapshot-retention.ts";

/** Destroy has already observed this snapshot's recording provider running. */
export const PreparedSnapshotOwner = Context.Reference<string | undefined>(
  "@lando/data-mover/PreparedSnapshotOwner",
  { defaultValue: () => undefined },
);

type SelectedProvider = Effect.Effect<RuntimeProviderShape, DataTransferError>;
type RemovalError = DataTransferError | SnapshotNotFoundError;
type Prune = { readonly prune: true };
type RecoveryCheck = Effect.Effect<void, DataTransferError>;
type ConfirmedNative = {
  readonly native: VolumeSnapshotRef;
  readonly proof: string;
  readonly remove: (check: RecoveryCheck) => RecoveryCheck;
};
const sameSidecar = Schema.toEquivalence(SnapshotSidecar);

export const removeLockedSnapshot = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  locks: SnapshotLocks,
  selection: {
    readonly info: SnapshotSidecar;
    readonly confirmedNative: ConfirmedNative | undefined;
    readonly archives: ReadonlyMap<string, string>;
    readonly check: RecoveryCheck;
  },
) {
  const { info, confirmedNative: removal } = selection;
  const handle = snapshotHandle(info);
  if (!locks.holds(handle)) return yield* Effect.fail(stateFailure("remove-snapshot", "Lock not held."));
  const bucket = yield* openSnapshot(persistence, handle);
  const pending =
    removal === undefined ? info : { ...info, native: removal.native, nativeRemovalProof: removal.proof };
  if (info.native !== undefined) {
    if (removal === undefined) return yield* Effect.fail(stateFailure("verify-snapshot", info.id));
    yield* selection.check;
    // Record intent before the provider call so even a hard stop after deletion is retryable.
    yield* bucket
      .mutate((current) => {
        if (current === null || !sameSidecar(current, info))
          return Effect.fail(stateFailure("verify-sidecar", info.id));
        return Effect.succeed(
          info.nativeRemovalProof === undefined
            ? ({ _tag: "Set", value: pending, result: undefined } as const)
            : ({ _tag: "Keep", result: undefined } as const),
        );
      })
      .pipe(mapFailures((cause) => stateFailure("prepare-removal", cause)));
    yield* removal.remove(selection.check);
  }
  yield* bucket
    .mutate((current) =>
      Effect.gen(function* () {
        if (current === null || !sameSidecar(current, pending))
          return yield* Effect.fail(stateFailure("verify-sidecar", info.id));
        yield* selection.check;
        // Earlier members may have taken time to remove. Compare this copy at the point of unlink.
        if (info.native === undefined) {
          const path = yield* snapshotArchivePath(persistence.paths, info);
          const evidence = yield* archiveEvidence(path);
          if (selection.archives.get(path) !== evidence)
            return yield* Effect.fail(stateFailure("verify-archive", info.id));
          if (evidence !== "absent") yield* removeSnapshotArchive(path);
        }
        return { _tag: "Remove", result: undefined } as const;
      }),
    )
    .pipe(
      mapFailures((cause) =>
        cause instanceof DataTransferError && cause.operation === "purge-recovery"
          ? cause
          : stateFailure("remove-sidecar", cause),
      ),
    );
  yield* removeEmptySnapshotDirectories(persistence, info);
});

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
  const remove = withSnapshotLocks(persistence.stateStore, [handle], (locks) =>
    Effect.gen(function* () {
      const info = yield* findSnapshotInfo(persistence, handle);
      const expected = yield* ExpectedSnapshotSidecar;
      if (expected === null || (expected !== undefined && !sameSidecar(info, expected)))
        return yield* Effect.fail(stateFailure("verify-sidecar", info.id));
      const { pins, holds } = yield* recoveryJournal(persistence, handle.ownerKey);
      const refs = yield* liveCheckpointRefs(persistence, info, pins);
      const bucket = yield* openSnapshot(persistence, handle);
      const held = holds(handle);
      if (policy?.prune && (held || (yield* pendingNativeRemoval(persistence, info)))) return false;
      const archive = yield* snapshotArchivePath(persistence.paths, info);
      const receipt = yield* hasCheckpointReceipt(persistence, info);
      let cleanup = info;
      if (!held && info.nativeRemovalProof && !receipt) {
        // Only an independently prepared owner purge can follow a released GC hold.
        if (
          !info.native ||
          !persistence.providerRegistry ||
          refs.length > 0 ||
          (yield* PreparedSnapshotOwner) !== info.native.provider
        )
          return yield* Effect.fail(stateFailure("verify-sidecar", info.id));
        const confirmedNative = yield* verifyRecoveryIntent(persistence, persistence.providerRegistry, info);
        const check = Effect.gen(function* () {
          const journal = yield* recoveryJournal(persistence, handle.ownerKey);
          if (journal.holds(handle) || (yield* liveCheckpointRefs(persistence, info, journal.pins)).length)
            return yield* Effect.fail(stateFailure("verify-sidecar", info.id));
        });
        yield* removeLockedSnapshot(persistence, locks, {
          info,
          confirmedNative,
          check,
          archives: new Map(),
        });
        return true;
      }
      if (held || refs.length > 0) {
        // Retiring one of several checkpoints prunes only its stale pin, not the shared archive.
        if (!held && !receipt && refs.length > 0 && refs.length !== info.checkpointRefs?.length)
          yield* bucket
            .mutate((current) =>
              current !== null && sameSidecar(current, info)
                ? Effect.succeed({
                    _tag: "Set",
                    value: { ...info, checkpointRefs: refs },
                    result: undefined,
                  } as const)
                : Effect.fail(stateFailure("verify-sidecar", info.id)),
            )
            .pipe(mapFailures((cause) => stateFailure("checkpoint-unpin", cause)));
        if (policy?.prune) return false;
        return yield* Effect.fail(
          new DataTransferError({
            message: held
              ? `Snapshot ${info.id} is protected after an interrupted apps:gc cleanup.`
              : `Snapshot ${info.id} is referenced by app checkpoints.`,
            operation: "remove-checkpoint-member",
            remediation: held
              ? "If the app folder is still missing, review the remaining backups with `lando apps:gc`."
              : "Remove the referencing app checkpoints before deleting this snapshot.",
          }),
        );
      }
      if (info.native !== undefined && !receipt) {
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
            return yield* new DataTransferError({
              operation: "removeVolumeSnapshot",
              message: `Snapshot ${info.id} is missing on this engine. Its original engine is unknown.`,
              remediation:
                "Keep the record if you need the data. If you no longer need a standalone snapshot, review `lando snapshots:forget ID --store STORE --dry-run` in its app folder. Forgetting releases image protection.",
            });
          native = { ...native, engine: observed.engine };
          // A retry after an interrupted DELETE can prove absence only on this engine.
          cleanup = { ...info, native };
          yield* bucket.set(cleanup).pipe(mapFailures((cause) => stateFailure("bind-snapshot", cause)));
        }
        const remove = Effect.suspend(() =>
          Effect.scoped(
            recording.removeVolumeSnapshot(native, runtimeReady ? { startRuntime: false } : undefined),
          ),
        ).pipe(mapFailures(failure));
        if (unboundCheckpointMember(info)) {
          // Preflight and deletion can select different adapters. Require unique positive
          // evidence from the deleting adapter under the member lock, even for direct removal.
          const proof = yield* checkpointReceipt(persistence, info);
          const observed = yield* nativeEvidence(info, native, () =>
            Effect.succeed({
              provider: recording,
              prepare: runtimeReady ? Effect.void : (recording.ensureReady ?? Effect.void),
            }),
          ).pipe(mapFailures(failure));
          if (observed?.status !== "present")
            return yield* Effect.fail(
              failure("No unique matching unbound snapshot on the recording provider."),
            );
          // A listing may take time. Recheck the sidecar and do not start a different runtime after the probe.
          const current = yield* findSnapshotInfo(persistence, handle);
          if (!sameSidecar(current, info)) return yield* Effect.fail(stateFailure("verify-sidecar", info.id));
          runtimeReady = true;
          if (observed.engine !== undefined) {
            // A stale pin without a journal can come from an abandoned capture. Bind
            // its inspection just like preflight, but never switch a pending deletion.
            if (expected !== undefined || (yield* pendingNativeRemoval(persistence, info)))
              return yield* Effect.fail(failure("The recording provider changed during retirement."));
            native = { ...native, engine: observed.engine };
            yield* bucket
              .mutate((current) =>
                current !== null && sameSidecar(current, info)
                  ? Effect.succeed({ _tag: "Set", value: { ...info, native }, result: undefined } as const)
                  : Effect.fail(stateFailure("verify-sidecar", info.id)),
              )
              .pipe(mapFailures((cause) => stateFailure("bind-snapshot", cause)));
            cleanup = { ...info, native };
            yield* remove;
          } else {
            const confirmed = { ...info, nativeRemovalProof: proof };
            const save = bucket
              .mutate((current) =>
                current !== null && sameSidecar(current, info)
                  ? Effect.succeed({ _tag: "Set", value: confirmed, result: undefined } as const)
                  : Effect.fail(stateFailure("verify-sidecar", info.id)),
              )
              .pipe(mapFailures((cause) => stateFailure("confirm-removal", cause)));
            yield* Effect.uninterruptibleMask((restore) => restore(remove).pipe(Effect.andThen(save)));
            cleanup = confirmed;
          }
        } else yield* remove;
      }
      if (info.native) {
        yield* bucket
          .mutate((current) =>
            current !== null && sameSidecar(current, cleanup)
              ? Effect.succeed({ _tag: "Remove", result: undefined } as const)
              : Effect.fail(stateFailure("verify-sidecar", info.id)),
          )
          .pipe(mapFailures((cause) => stateFailure("remove-sidecar", cause)));
      } else {
        yield* removeSnapshotArchive(archive);
        yield* bucket.remove.pipe(mapFailures((cause) => stateFailure("remove-sidecar", cause)));
      }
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
