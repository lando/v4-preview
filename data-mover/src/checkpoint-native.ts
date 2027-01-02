import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { VolumeOperationError } from "@lando/sdk/errors";
import { type SnapshotInfo, VolumeSnapshotInspection, type VolumeSnapshotRef } from "@lando/sdk/schema";
import type { ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { lacksPodmanSnapshotMarker, legacyPodmanSnapshotDetails } from "./snapshot-owner.ts";

type NativeProvider = {
  readonly provider: RuntimeProviderShape;
  readonly prepare: Effect.Effect<void, ProviderError>;
};

export type SelectNative<E, R> = (native: VolumeSnapshotRef) => Effect.Effect<NativeProvider, E, R>;

/** Choose an admissible probe without starting the engine or calling the provider. */
export const planNativeProbe = Effect.fnUntraced(function* <E, R>(
  info: SnapshotInfo,
  native: VolumeSnapshotRef,
  select: SelectNative<E, R>,
) {
  const legacy = () =>
    new VolumeOperationError({
      providerId: native.provider,
      operation: "inspectVolumeSnapshot",
      ...legacyPodmanSnapshotDetails(info.id),
    });
  if (lacksPodmanSnapshotMarker(native)) return yield* legacy();
  if (native.digest !== info.digest || native.sizeBytes !== info.sizeBytes) return;
  const { provider, prepare } = yield* select(native);
  if (provider.id !== native.provider) return;
  if (lacksPodmanSnapshotMarker(native, provider)) return yield* legacy();
  const { inspectVolumeSnapshot, listVolumeSnapshots } = provider;
  if (inspectVolumeSnapshot)
    return Effect.gen(function* () {
      yield* prepare;
      const observed = yield* inspectVolumeSnapshot.call(provider, native);
      if (!Schema.is(VolumeSnapshotInspection)(observed)) return;
      if (isPodmanStorageIdentity(observed.engine) && !isPodmanStorageIdentity(native.engine))
        return yield* legacy();
      if (native.engine && observed.engine.fingerprint !== native.engine.fingerprint) return;
      return observed;
    });
  // A listing can prove presence for an unbound third-party artifact, never engine identity or absence.
  if (native.engine || !listVolumeSnapshots) return;
  return Effect.gen(function* () {
    yield* prepare;
    const artifacts = yield* listVolumeSnapshots.call(provider);
    const matches = artifacts.filter(({ ref }) => ref.id === native.id);
    const ref = matches[0]?.ref;
    const listed =
      matches.length === 1 &&
      ref !== undefined &&
      ref.provider === native.provider &&
      ref.engine === undefined &&
      ref.format === native.format &&
      ref.digest === native.digest &&
      ref.sizeBytes === native.sizeBytes;
    if (listed) return { status: "present", engine: undefined } as const;
  });
});

export const nativeEvidence = Effect.fnUntraced(function* <E, R>(
  info: SnapshotInfo,
  native: VolumeSnapshotRef,
  select: SelectNative<E, R>,
) {
  const probe = yield* planNativeProbe(info, native, select);
  if (probe) return yield* probe;
});
