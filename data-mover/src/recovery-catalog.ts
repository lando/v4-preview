import { sameImageId } from "@lando/container-runtime/image-pull";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  SNAPSHOT_STORE_LABEL,
  STORE_LABEL,
  VOLUME_OWNER_LABEL,
  VOLUME_SELECTOR_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "@lando/container-runtime/labels";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { DataTransferError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  VolumeSnapshotInspection,
  type VolumeSnapshotRef,
  appIdentityKey,
  snapshotHandle,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { advanceCheckpointEntry, checkpointEntry, liveCheckpointRefs } from "./checkpoint-store.ts";
import { recoveryJournal } from "./recovery-journal.ts";
import { readRecoveryOwner } from "./recovery-owner.ts";
import type { SnapshotSidecar } from "./snapshot-catalog.ts";
import { withSnapshotLocks } from "./snapshot-lock.ts";
import { snapshotStoreIdentity } from "./snapshot-paths.ts";
import { removeLockedSnapshot } from "./snapshot-removal.ts";

export { recoveryInventory } from "./recovery-owner.ts";

const changed = () =>
  new DataTransferError({
    operation: "purge-recovery",
    message: "The app folder or its recovery catalog changed after confirmation.",
    remediation: "Run `lando apps:gc` again and review the remaining checkpoints and snapshots.",
  });

const nativeRecoveryReference = (info: SnapshotSidecar) => {
  const { native } = info;
  if (
    native === undefined ||
    native.id !== info.id ||
    native.format !== "native" ||
    info.format !== undefined ||
    !native.provider ||
    !native.digest ||
    native.digest !== info.digest ||
    native.sizeBytes !== info.sizeBytes
  )
    return undefined;
  return native;
};

/** No startup authority if even one sidecar disagrees with its native reference. */
export const recoveryRecordingOwners = (snapshots: readonly SnapshotSidecar[]) => {
  const owners = new Set<ProviderId>();
  for (const info of snapshots) {
    if (info.native === undefined) continue;
    const native = nativeRecoveryReference(info);
    if (!native) return undefined;
    owners.add(ProviderId.make(native.provider));
  }
  return owners;
};

const prepareNativeRemoval = Effect.fnUntraced(function* (
  installation: { readonly identity: string; readonly dataRoot: string },
  registry: typeof RuntimeProviderRegistry.Service,
  info: SnapshotSidecar,
) {
  const native = nativeRecoveryReference(info);
  const failure = (cause: unknown) =>
    new DataTransferError({
      operation: "verify-snapshot",
      message: `Cannot verify the recording provider or ownership of snapshot ${info.id}.`,
      remediation: `Reconnect the recording engine for ${info.native?.provider} and review \`lando apps:gc\` again.`,
      cause,
    });
  if (native === undefined) return yield* Effect.fail(failure("Invalid native reference."));
  const provider = yield* registry.select(ProviderId.make(native.provider)).pipe(mapFailures(failure));
  if (
    provider.id !== native.provider ||
    provider.capabilities.volumeSnapshot !== "native" ||
    provider.inspectVolumeSnapshot === undefined ||
    provider.listVolumeSnapshots === undefined
  )
    return yield* Effect.fail(failure("Recording provider cannot inspect snapshots."));
  const { identity, dataRoot } = installation;
  const { inspectVolumeSnapshot, listVolumeSnapshots } = provider;
  const inspect = Effect.fnUntraced(function* (ref: VolumeSnapshotRef) {
    const observed = yield* inspectVolumeSnapshot.call(provider, ref).pipe(mapFailures(failure));
    if (!Schema.is(VolumeSnapshotInspection)(observed))
      return yield* Effect.fail(failure("Unknown snapshot engine."));
    const { engine, status } = observed;
    const { engine: recorded, ...image } = ref;
    if (recorded !== undefined && recorded.fingerprint !== engine.fingerprint)
      return yield* Effect.fail(failure("The snapshot belongs to another engine."));
    const legacy = ref.provider === "lando" && recorded === undefined;
    if (legacy && (status !== "present" || info.nativeRemovalProof !== undefined))
      return yield* Effect.fail(failure("Cannot establish the original engine of a missing snapshot."));
    // A reconnected engine can have a different endpoint. Bind the proof to storage, not the socket.
    const proof = sha256Hex(JSON.stringify([engine.fingerprint, identity, info.owner, info.store, image]));
    if (info.nativeRemovalProof !== undefined && info.nativeRemovalProof !== proof)
      return yield* Effect.fail(failure("The verified snapshot or its recording engine changed."));
    return { proof, status, engine, native: legacy ? { ...ref, engine } : ref };
  });
  const verify = Effect.fnUntraced(function* (ref: VolumeSnapshotRef) {
    const matches = (yield* listVolumeSnapshots.call(provider).pipe(mapFailures(failure))).filter(
      ({ ref, labels }) =>
        ref.id === native.id ||
        labels[SNAPSHOT_ID_LABEL] === native.id ||
        sameImageId(ref.digest, native.digest),
    );
    const observed = yield* inspect(ref);
    // Filtered lists can omit renamed images and tags whose id labels disagree.
    if (matches.length === 0 && observed.status === "absent" && info.nativeRemovalProof === observed.proof)
      return observed;
    const artifact = matches[0];
    if (
      matches.length !== 1 ||
      artifact === undefined ||
      observed.status !== "present" ||
      artifact.ref.id !== native.id ||
      artifact.ref.provider !== native.provider ||
      (native.provider === "lando" && artifact.ref.engine?.fingerprint !== observed.engine.fingerprint) ||
      artifact.ref.format !== native.format ||
      !sameImageId(artifact.ref.digest, native.digest) ||
      artifact.ref.sizeBytes !== native.sizeBytes ||
      artifact.labels[SNAPSHOT_STORE_LABEL] !== identity ||
      (artifact.labels[LANDO_DATA_ROOT_LABEL] ?? dataRoot) !== dataRoot ||
      artifact.labels[PROVIDER_LABEL] !== native.provider ||
      artifact.labels[SNAPSHOT_ID_LABEL] !== info.id ||
      artifact.labels[VOLUME_SNAPSHOT_LABEL] !== "TRUE" ||
      artifact.labels[VOLUME_OWNER_LABEL] !== undefined ||
      artifact.labels[VOLUME_SELECTOR_LABEL] !== undefined ||
      artifact.labels[APP_ROOT_LABEL] !== info.owner.appRoot ||
      artifact.labels[APP_LABEL] !== info.store.app ||
      artifact.labels[STORE_LABEL] !== info.store.store ||
      Object.entries(info.labels ?? {}).some(([name, value]) => artifact.labels[name] !== value)
    )
      return yield* Effect.fail(failure("The engine has no unique matching snapshot."));
    return observed;
  });
  const initial = yield* verify(native);
  const recheck = Effect.gen(function* () {
    const current = yield* verify(initial.native);
    if (current.proof !== initial.proof || current.status !== initial.status)
      return yield* Effect.fail(failure("The snapshot changed after verification."));
  });
  const remove = Effect.fnUntraced(function* (check: Effect.Effect<void, DataTransferError>) {
    yield* recheck;
    if (initial.status === "absent") return;
    yield* check;
    yield* Effect.scoped(
      provider.removeVolumeSnapshot(initial.native, { startRuntime: false, expectedEngine: initial.engine }),
    ).pipe(
      mapFailures(
        (cause) =>
          new DataTransferError({
            operation: "removeVolumeSnapshot",
            message: `Provider ${native.provider} could not remove snapshot ${info.id}.`,
            remediation: "Reconnect the recording engine and run `lando apps:gc` again.",
            cause,
          }),
      ),
    );
    // An idempotent DELETE can also succeed on another engine that never had the image.
    const after = yield* inspect(initial.native);
    if (after.proof !== initial.proof || after.status !== "absent")
      return yield* Effect.fail(failure("Cannot confirm removal on the recording engine."));
  });
  return { native: initial.native, proof: initial.proof, recheck, remove };
});

/** The caller holds the app mutation lock. Lock missing members too, then validate the entire
 * confirmed set before releasing a single pin. Never sweep a directory for additional payloads. */
export const prepareConfirmedRecovery = Effect.fn("DataMover.prepareConfirmedRecovery")(function* (
  root: AbsolutePath,
  approval: string,
  stillMissing: Effect.Effect<boolean>,
) {
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  const registry = yield* RuntimeProviderRegistry;
  const read = readRecoveryOwner(access, appIdentityKey("owner", root));
  const before = yield* read;
  if (before?.approval !== approval || before.root !== root) return yield* Effect.fail(changed());
  const handles = [
    ...before.snapshots.map(snapshotHandle),
    ...(before.pending?.snapshots ?? []),
    ...[...before.manifests, ...before.retirements].flatMap((entry) =>
      entry.members.map(({ handle }) => handle),
    ),
  ];
  const requireMissing = stillMissing.pipe(
    Effect.flatMap((missing) => (missing ? Effect.void : Effect.fail(changed()))),
  );
  const validate = Effect.gen(function* () {
    const current = yield* read;
    if (current?.approval !== approval) return yield* Effect.fail(changed());
    yield* requireMissing;
    return current;
  });
  // Release the member locks before teardown acquires volume locks or publishes events.
  const removals = yield* withSnapshotLocks(access.stateStore, handles, () =>
    Effect.gen(function* () {
      const prepared = [];
      for (const info of before.snapshots) {
        const confirmedNative =
          info.native === undefined
            ? undefined
            : yield* prepareNativeRemoval(
                { identity: yield* snapshotStoreIdentity(access), dataRoot: before.dataRoot },
                registry,
                info,
              );
        yield* liveCheckpointRefs(access, info);
        prepared.push({ info, confirmedNative });
      }
      yield* validate;
      return prepared;
    }),
  );
  const remove = withSnapshotLocks(access.stateStore, handles, (locks) =>
    Effect.gen(function* () {
      // Event subscribers ran without the member locks. Recheck every image before retiring any manifest.
      for (const { confirmedNative } of removals)
        if (confirmedNative !== undefined) yield* confirmedNative.recheck;
      const current = yield* validate;
      // One atomic hold covers even the members of manifests we have not retired yet.
      const records = new Map(
        [...current.manifests, ...current.retirements].map((entry) => [entry.id, entry]),
      );
      const journal = yield* recoveryJournal(access, appIdentityKey("owner", root));
      const batch = yield* journal.remember(
        {
          root,
          dataRoot: current.dataRoot,
          checkpoints: [...records.values()],
          snapshots: current.snapshots.map(snapshotHandle),
        },
        current.pending,
      );
      const check = batch.check.pipe(Effect.andThen(requireMissing));
      for (const record of current.manifests) {
        const { bucket } = yield* checkpointEntry(access, record);
        yield* check;
        yield* advanceCheckpointEntry(bucket, "remove", record);
      }
      for (const { info, confirmedNative } of removals) {
        if ((yield* liveCheckpointRefs(access, info)).length > 0) return yield* Effect.fail(changed());
        yield* removeLockedSnapshot(access, locks, {
          info,
          confirmedNative,
          archives: current.archives,
          check,
        });
      }
      for (const record of current.ordinaryRetirements) {
        const { bucket } = yield* checkpointEntry(access, record, "retirement");
        yield* check;
        yield* advanceCheckpointEntry(bucket, "complete", record);
      }
      yield* requireMissing;
      yield* batch.complete;
      return removals.length;
    }),
  );
  return { apps: before.apps, remove };
});
