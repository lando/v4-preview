import { PortablePath, type VolumeInfo, VolumeLocator, type VolumeRef } from "@lando/sdk/schema";
import type { EphemeralRunSpec, ExecResult, ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { requireAppVolume, requireBorrowableVolumeNames } from "./app-volume-reservation.ts";
import { VOLUME_INSTANCE_LABEL, VOLUME_OWNER_LABEL } from "./labels.ts";

import {
  type MountedVolumeTarget,
  type NativeVolume,
  NativeVolumeSchema,
  type VolumeAdoptionTarget,
  type VolumeObservationProvider,
  adoptNativeVolumeWitness,
  resolveNativeVolumeIdentity,
  volumeCoordinationKey,
  volumeObservationFailure,
} from "./native-volume-identity.ts";
import { VOLUME_WITNESS_MOUNT } from "./volume-witness-helper.ts";

export const volumeWitnessRunners = (
  run: (
    spec: Omit<EphemeralRunSpec, "image">,
    source?: EphemeralRunSpec["mountsFrom"],
  ) => Effect.Effect<ExecResult, ProviderError>,
) => ({
  runWitness: (target: MountedVolumeTarget, command: readonly string[], readOnly: boolean) =>
    run({ command, captureStdout: true, remove: true }, { containerId: target.containerId, readOnly }),
  runVolumeWitness: (nativeName: string, command: readonly string[]) =>
    run({
      command,
      captureStdout: true,
      mounts: [
        {
          type: "volume",
          store: nativeName,
          target: PortablePath.make(VOLUME_WITNESS_MOUNT),
          readOnly: true,
        },
      ],
      remove: true,
    }),
});

export {
  type MountedVolumeTarget,
  type VolumeAdoptionTarget,
  resolveNativeVolumeIdentity,
} from "./native-volume-identity.ts";

const Mount = Schema.Struct({
  Type: Schema.String,
  Destination: Schema.String,
  Name: Schema.optionalKey(Schema.String),
});
const Container = Schema.Struct({ Mounts: Schema.Array(Mount) });
const resolveMountedVolume = Effect.fnUntraced(
  function* (provider: VolumeObservationProvider, target: MountedVolumeTarget) {
    const request = provider.api.request;
    if (request === undefined) return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    const containerResponse = yield* request({
      method: "GET",
      path: `/containers/${encodeURIComponent(target.containerId)}/json`,
    });
    if (containerResponse.status !== 200)
      return yield* Effect.fail(
        volumeObservationFailure(provider.providerId, "observeVolume", { status: containerResponse.status }),
      );
    const container = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Container))(
      containerResponse.body,
    );
    // A mounted witness borrows all mounts from this container, not just the destination.
    yield* requireBorrowableVolumeNames(provider, "observeVolume", {
      mounts: container.Mounts,
      missing: () => volumeObservationFailure(provider.providerId),
    });
    const matches = container.Mounts.filter((mount) => mount.Destination === target.destination);
    const mount = matches[0];
    if (matches.length !== 1 || mount?.Type !== "volume" || !mount.Name) {
      return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    }
    const response = yield* request({ method: "GET", path: `/volumes/${encodeURIComponent(mount.Name)}` });
    if (response.status !== 200)
      return yield* Effect.fail(
        volumeObservationFailure(provider.providerId, "observeVolume", { status: response.status }),
      );
    const volume = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NativeVolumeSchema))(
      response.body,
    );
    if (volume.Name !== mount.Name) return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    return volume;
  },
  (effect, provider) =>
    Effect.catchTag(effect, "SchemaError", (cause) =>
      Effect.fail(volumeObservationFailure(provider.providerId, "observeVolume", { cause })),
    ),
);

export const locateVolume = Effect.fn("RuntimeProvider.locateVolume")(
  function* (
    provider: VolumeObservationProvider,
    ref: VolumeRef,
    options?: Parameters<RuntimeProviderShape["locateVolume"]>[1],
  ) {
    const endpointNamespace = provider.endpointNamespace;
    const request = provider.api.request;
    if (endpointNamespace === undefined || request === undefined) {
      return yield* Effect.fail(volumeObservationFailure(provider.providerId, "locateVolume"));
    }
    const key = JSON.stringify([`endpoint:${endpointNamespace}`, ref.store]);
    const response = yield* request({ method: "GET", path: `/volumes/${encodeURIComponent(ref.store)}` });
    if (response.status === 404) {
      return yield* Schema.decodeUnknownEffect(VolumeLocator)({
        coordinationKey: key,
        nativeName: ref.store,
        presence: "absent",
      });
    }
    if (response.status !== 200)
      return yield* Effect.fail(
        volumeObservationFailure(provider.providerId, "locateVolume", { status: response.status }),
      );
    const volume = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NativeVolumeSchema))(
      response.body,
    );
    if (volume.Name !== ref.store)
      return yield* Effect.fail(volumeObservationFailure(provider.providerId, "locateVolume"));
    const resolution = yield* resolveNativeVolumeIdentity(
      provider,
      volume,
      options?.metadataOnly ? undefined : { _tag: "named" },
    );
    return yield* Schema.decodeUnknownEffect(VolumeLocator)({
      coordinationKey: key,
      nativeName: volume.Name,
      presence: "present",
      ...(volume.Labels == null ? {} : { labels: volume.Labels }),
      ...(resolution.identity === undefined ? {} : { identity: resolution.identity }),
    });
  },
  (effect, provider, ref, options?) => {
    const offline = (error: ProviderError) =>
      options?.metadataOnly && provider.endpointNamespace !== undefined
        ? Effect.succeed<VolumeLocator>({
            coordinationKey: JSON.stringify([`endpoint:${provider.endpointNamespace}`, ref.store]),
            nativeName: ref.store,
          })
        : Effect.fail(error);
    return requireAppVolume(provider, "locateVolume", ref.store).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          error._tag === "ProviderUnavailableError" ? offline(error) : Effect.fail(error),
        onSuccess: () =>
          effect.pipe(
            Effect.catchTag("SchemaError", (cause) =>
              Effect.fail(volumeObservationFailure(provider.providerId, "locateVolume", { cause })),
            ),
            Effect.catch(offline),
          ),
      }),
    );
  },
);

export const volumeInfo = (target: MountedVolumeTarget, volume: NativeVolume): VolumeInfo => {
  const instanceId = volume.Labels?.[VOLUME_INSTANCE_LABEL];
  return {
    ref: { app: target.app, store: volume.Name },
    ...(instanceId ? { instanceId, provenance: "known" as const } : { provenance: "legacy" as const }),
    ...(volume.Labels == null ? {} : { labels: volume.Labels }),
  };
};

export const observeMountedVolume = Effect.fn("RuntimeProvider.observeMountedVolume")(function* (
  provider: VolumeObservationProvider,
  target: MountedVolumeTarget,
) {
  const volume = yield* resolveMountedVolume(provider, target);
  const base = volumeInfo(target, volume);
  const resolution = yield* resolveNativeVolumeIdentity(provider, volume, { _tag: "mounted", target });
  return resolution.identity === undefined ? base : { ...base, identity: resolution.identity };
});

export const adoptMountedVolume = Effect.fn("RuntimeProvider.adoptMountedVolume")(function* (
  provider: VolumeObservationProvider,
  target: VolumeAdoptionTarget,
) {
  const volume = yield* resolveMountedVolume(provider, target);
  if (volume.Driver !== "local" || Object.keys(volume.Options ?? {}).length !== 0)
    return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  const owner = volume.Labels?.[VOLUME_OWNER_LABEL];
  if (owner !== undefined && owner !== target.ownerRoot)
    return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  if (owner && volume.Labels?.[VOLUME_INSTANCE_LABEL]) {
    const observed = yield* observeMountedVolume(provider, target);
    if (!observed.identity || observed.identity.ownerRoot !== target.ownerRoot)
      return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    return observed;
  }
  const key = yield* volumeCoordinationKey(provider, volume.Name);
  if (!key) return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  const witness = yield* adoptNativeVolumeWitness(provider, volume, target);
  if (!witness || witness.ownerRoot !== target.ownerRoot)
    return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  const current = yield* resolveMountedVolume(provider, target);
  if (
    current.Labels?.[VOLUME_OWNER_LABEL] !== undefined &&
    current.Labels[VOLUME_OWNER_LABEL] !== target.ownerRoot
  )
    return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  if (
    current.Name !== volume.Name ||
    current.Driver !== "local" ||
    Object.keys(current.Options ?? {}).length !== 0 ||
    (yield* volumeCoordinationKey(provider, current.Name)) !== key
  )
    return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  const resolution = yield* resolveNativeVolumeIdentity(provider, current, { _tag: "mounted", target });
  const identity = resolution.identity;
  if (
    identity === undefined ||
    identity.origin !== "adopted" ||
    identity.generation !== witness.generation ||
    identity.ownerRoot !== target.ownerRoot
  )
    return yield* Effect.fail(volumeObservationFailure(provider.providerId));
  return {
    ...volumeInfo(target, current),
    identity,
  };
});
