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
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { DataTransferError } from "@lando/sdk/errors";
import {
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  VolumeSnapshotInspection,
  type VolumeSnapshotRef,
} from "@lando/sdk/schema";
import type { ProviderError, RuntimeProviderRegistry, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import type { SnapshotPersistence, SnapshotSidecar } from "./snapshot-catalog.ts";
import { lacksPodmanSnapshotMarker, legacyPodmanSnapshotDetails } from "./snapshot-owner.ts";
import { containedCatalogPath, snapshotStoreIdentity } from "./snapshot-paths.ts";

export const nativeRecoveryReference = (info: SnapshotSidecar) => {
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

/** No startup authority if a sidecar disagrees with its reference or lacks a required binding. */
export const recoveryRecordingOwners = (snapshots: readonly SnapshotSidecar[]) => {
  const owners = new Set<ProviderId>();
  for (const info of snapshots) {
    if (info.native === undefined) continue;
    const native = nativeRecoveryReference(info);
    if (!native || lacksPodmanSnapshotMarker(native)) return undefined;
    owners.add(ProviderId.make(native.provider));
  }
  return owners;
};

type Prepare = (provider: RuntimeProviderShape) => Effect.Effect<void, ProviderError>;

export const prepareNativeRemoval = Effect.fnUntraced(function* (
  installation: { readonly identity: string; readonly dataRoot: string },
  registry: typeof RuntimeProviderRegistry.Service,
  info: SnapshotSidecar,
  prepare?: Prepare,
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
  const legacy = () =>
    new DataTransferError({
      operation: "verify-snapshot",
      ...legacyPodmanSnapshotDetails(info.id),
    });
  if (lacksPodmanSnapshotMarker(native)) return yield* legacy();
  const provider = yield* registry.select(ProviderId.make(native.provider)).pipe(mapFailures(failure));
  if (provider.id !== native.provider) return yield* Effect.fail(failure("Recording provider changed."));
  if (lacksPodmanSnapshotMarker(native, provider)) return yield* legacy();
  if (
    provider.capabilities.volumeSnapshot !== "native" ||
    provider.inspectVolumeSnapshot === undefined ||
    provider.listVolumeSnapshots === undefined
  )
    return yield* Effect.fail(failure("Recording provider cannot inspect snapshots."));
  if (prepare) yield* prepare(provider).pipe(mapFailures(failure));
  const { identity, dataRoot } = installation;
  const { inspectVolumeSnapshot, listVolumeSnapshots } = provider;
  const inspect = Effect.fnUntraced(function* (ref: VolumeSnapshotRef) {
    const observed = yield* inspectVolumeSnapshot.call(provider, ref).pipe(mapFailures(failure));
    if (!Schema.is(VolumeSnapshotInspection)(observed))
      return yield* Effect.fail(failure("Unknown snapshot engine."));
    const { engine, status } = observed;
    const { engine: recorded, ...image } = ref;
    if (isPodmanStorageIdentity(engine) && !isPodmanStorageIdentity(recorded)) return yield* legacy();
    if (recorded !== undefined && recorded.fingerprint !== engine.fingerprint)
      return yield* Effect.fail(failure("The snapshot belongs to another engine."));
    // A reconnected engine can have a different endpoint. Bind the proof to storage, not the socket.
    const proof = sha256Hex(JSON.stringify([engine.fingerprint, identity, info.owner, info.store, image]));
    if (info.nativeRemovalProof !== undefined && info.nativeRemovalProof !== proof)
      return yield* Effect.fail(failure("The verified snapshot or its recording engine changed."));
    return { proof, status, engine };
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
      return { ...observed, native: ref };
    const artifact = matches[0];
    const listedEngine = artifact?.ref.engine;
    if (
      matches.length !== 1 ||
      artifact === undefined ||
      observed.status !== "present" ||
      artifact.ref.id !== native.id ||
      artifact.ref.provider !== native.provider ||
      ((listedEngine !== undefined ||
        native.provider === "lando" ||
        isPodmanStorageIdentity(observed.engine)) &&
        listedEngine?.fingerprint !== observed.engine.fingerprint) ||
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
    return { ...observed, native: ref.engine === undefined ? { ...ref, engine: observed.engine } : ref };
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

/** A separate owner purge must verify GC intent with the original engine-bound rules. */
export const verifyRecoveryIntent = Effect.fnUntraced(function* (
  access: SnapshotPersistence,
  registry: typeof RuntimeProviderRegistry.Service,
  info: SnapshotSidecar,
  prepare?: Prepare,
) {
  const identity = yield* snapshotStoreIdentity(access);
  const dataRoot = yield* containedCatalogPath(access.paths.roots.userDataRoot, []);
  return yield* prepareNativeRemoval({ identity, dataRoot }, registry, info, prepare);
});
