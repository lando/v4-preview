import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import { ProviderId, type SnapshotHandle, type VolumeSnapshotRef } from "@lando/sdk/schema";
import type { RuntimeProviderShape, StateBucket } from "@lando/sdk/services";
import { Context, Effect, Schema } from "effect";
import { nativeEvidence } from "./checkpoint-native.ts";
import { nativeRecoveryReference } from "./recovery-native.ts";
import {
  type SnapshotPersistence,
  SnapshotSidecar,
  checkpointReceipt,
  findSnapshotInfo,
  pendingNativeRemoval,
  unboundCheckpointMember,
} from "./snapshot-catalog.ts";
import { lacksPodmanSnapshotMarker, legacyPodmanSnapshotDetails } from "./snapshot-owner.ts";
import { stateFailure } from "./snapshot-paths.ts";

/** Destroy has already observed this snapshot's recording provider running. */
export const PreparedSnapshotOwner = Context.Reference<string | undefined>(
  "@lando/data-mover/PreparedSnapshotOwner",
  { defaultValue: () => undefined },
);

export type SelectedProvider = Effect.Effect<RuntimeProviderShape, DataTransferError>;
export const sameSidecar = Schema.toEquivalence(SnapshotSidecar);

/** Remove the image under the member lock and return the sidecar to unlink, or skip pruning it. */
export const removeNativeSnapshot = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  selectedProvider: SelectedProvider,
  target: {
    readonly info: SnapshotSidecar & { readonly native: VolumeSnapshotRef };
    readonly handle: SnapshotHandle;
    readonly bucket: StateBucket<SnapshotSidecar>;
    readonly preflighted: boolean;
    readonly prune: boolean;
  },
) {
  const { info, handle, bucket, preflighted, prune } = target;
  const { native } = info;
  const recordingId = native.provider;
  const legacy = () => {
    const details = legacyPodmanSnapshotDetails(info.id);
    const canReviewForget =
      nativeRecoveryReference(info)?.provider === "lando" &&
      info.store.scope !== "global" &&
      !info.checkpointRefs?.length;
    return new DataTransferError({
      operation: "removeVolumeSnapshot",
      ...details,
      remediation: canReviewForget
        ? `${details.remediation} If you no longer need this standalone snapshot, review \`lando snapshots:forget ID --store STORE --dry-run\` in its app folder. Forgetting releases image protection.`
        : details.remediation,
    });
  };
  if (lacksPodmanSnapshotMarker(native)) {
    if (prune) return;
    return yield* legacy();
  }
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
  if (lacksPodmanSnapshotMarker(native, recording)) {
    if (prune) return;
    return yield* legacy();
  }
  const runtimeReady = (yield* PreparedSnapshotOwner) === recordingId;
  const remove = (ref: VolumeSnapshotRef, ready: boolean) =>
    Effect.suspend(() =>
      Effect.scoped(recording.removeVolumeSnapshot(ref, ready ? { startRuntime: false } : undefined)),
    ).pipe(mapFailures(failure));
  if (!unboundCheckpointMember(info) && (native.engine !== undefined || !recording.inspectVolumeSnapshot)) {
    yield* remove(native, runtimeReady);
    return info;
  }
  // Preflight and deletion can select different adapters. Require unique positive
  // evidence from the deleting adapter under the member lock, even for direct removal.
  const observed = yield* nativeEvidence(info, native, () =>
    Effect.succeed({
      provider: recording,
      prepare: runtimeReady ? Effect.void : (recording.ensureReady ?? Effect.void),
    }),
  ).pipe(mapFailures(failure));
  if (observed?.status !== "present")
    return yield* Effect.fail(failure("No unique matching unbound snapshot on the recording provider."));
  // A listing may take time. Recheck the sidecar and do not start a different runtime after the probe.
  const current = yield* findSnapshotInfo(persistence, handle);
  if (!sameSidecar(current, info)) return yield* Effect.fail(stateFailure("verify-sidecar", info.id));
  if (observed.engine !== undefined) {
    // A stale pin without a journal can come from an abandoned capture. Bind
    // its inspection just like preflight, but never switch a pending deletion.
    if (preflighted || (yield* pendingNativeRemoval(persistence, info)))
      return yield* Effect.fail(failure("The recording provider changed during retirement."));
    const bound = { ...native, engine: observed.engine };
    const cleanup = { ...info, native: bound };
    yield* bucket
      .mutate((current) =>
        current !== null && sameSidecar(current, info)
          ? Effect.succeed({ _tag: "Set", value: cleanup, result: undefined } as const)
          : Effect.fail(stateFailure("verify-sidecar", info.id)),
      )
      .pipe(mapFailures((cause) => stateFailure("bind-snapshot", cause)));
    yield* remove(bound, true);
    return cleanup;
  }
  const proof = yield* checkpointReceipt(persistence, info);
  const confirmed = { ...info, nativeRemovalProof: proof };
  const writeReceipt = (retry: boolean) =>
    bucket.mutate((current) =>
      current !== null && (sameSidecar(current, info) || (retry && sameSidecar(current, confirmed)))
        ? Effect.succeed({ _tag: "Set", value: confirmed, result: undefined } as const)
        : Effect.fail(stateFailure("verify-sidecar", info.id)),
    );
  const failedWrite = (cause: unknown) =>
    cause instanceof StateStoreError && cause.reason === "io" && cause.operation === "set";
  // Only this attempt has the provider's acknowledgement. Retry the write once under
  // the member lock. A failed directory sync can leave the exact receipt visible.
  const save = writeReceipt(false).pipe(
    Effect.catchIf(failedWrite, () => writeReceipt(true)),
    mapFailures((cause) =>
      failedWrite(cause)
        ? new DataTransferError({
            operation: "confirm-removal",
            message: `The provider confirmed deletion of snapshot ${info.id}, but Lando could not confirm saving the receipt.`,
            remediation:
              "Keep the snapshot record. Check disk space and permissions before retrying cleanup. An empty image list cannot replace a missing receipt.",
            cause,
          })
        : stateFailure("confirm-removal", cause),
    ),
  );
  yield* Effect.uninterruptibleMask((restore) => restore(remove(native, true)).pipe(Effect.andThen(save)));
  return confirmed;
});
