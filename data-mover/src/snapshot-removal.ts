import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, type SnapshotNotFoundError } from "@lando/sdk/errors";
import {
  type PrunePolicy,
  type SnapshotHandle,
  type VolumeSnapshotRef,
  snapshotHandle,
  snapshotInPruneBucket,
} from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import { liveCheckpointRefs } from "./checkpoint-store.ts";
import { recoveryJournal } from "./recovery-journal.ts";
import { verifyRecoveryIntent } from "./recovery-native.ts";
import { archiveEvidence } from "./recovery-owner.ts";
import {
  ExpectedSnapshotSidecar,
  type SnapshotPersistence,
  type SnapshotSidecar,
  findSnapshotInfo,
  hasCheckpointReceipt,
  listSnapshotInfos,
  openSnapshot,
  pendingNativeRemoval,
  removeEmptySnapshotDirectories,
  removeSnapshotArchive,
} from "./snapshot-catalog.ts";
import { type SnapshotLocks, withSnapshotLocks } from "./snapshot-lock.ts";
import {
  PreparedSnapshotOwner,
  type SelectedProvider,
  removeNativeSnapshot,
  sameSidecar,
} from "./snapshot-native-removal.ts";
import { snapshotArchivePath, stateFailure } from "./snapshot-paths.ts";
import { forSnapshotRetention } from "./snapshot-retention.ts";

export { PreparedSnapshotOwner };

type RemovalError = DataTransferError | SnapshotNotFoundError;
type Prune = { readonly prune: true };
type RecoveryCheck = Effect.Effect<void, DataTransferError>;
type ConfirmedNative = {
  readonly native: VolumeSnapshotRef;
  readonly proof: string;
  readonly remove: (check: RecoveryCheck) => RecoveryCheck;
};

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
          sameSidecar(current, pending)
            ? ({ _tag: "Keep", result: undefined } as const)
            : ({ _tag: "Set", value: pending, result: undefined } as const),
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
      const cleanup =
        info.native !== undefined && !receipt
          ? yield* removeNativeSnapshot(persistence, selectedProvider, {
              info: { ...info, native: info.native },
              handle,
              bucket,
              preflighted: expected !== undefined,
              prune: policy?.prune ?? false,
            })
          : info;
      if (cleanup === undefined) return false;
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
