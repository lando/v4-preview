import { randomUUID } from "node:crypto";
import { VolumeOperationError } from "@lando/sdk/errors";
import { AbsolutePath, type AppId, type PortablePath, VolumeIdentity } from "@lando/sdk/schema";
import type { ExecResult, ProviderError } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { type VolumeReservationRuntime, requireAppVolume } from "./app-volume-reservation.ts";
import { dockerEngineIdentity, isPodmanCompat } from "./engine-identity.ts";
import { VOLUME_INSTANCE_LABEL, VOLUME_OWNER_LABEL } from "./labels.ts";
import { makePodmanStorageIdentity } from "./podman/storage-identity.ts";
import { VOLUME_WITNESS_MOUNT, volumeWitnessCommand } from "./volume-witness-helper.ts";

export const NativeVolumeSchema = Schema.Struct({
  Name: Schema.NonEmptyString,
  Driver: Schema.optionalKey(Schema.String),
  Options: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
});

export type NativeVolume = typeof NativeVolumeSchema.Type;

export interface MountedVolumeTarget {
  readonly app: AppId;
  readonly containerId: string;
  readonly destination: PortablePath;
}

export interface VolumeAdoptionTarget extends MountedVolumeTarget {
  readonly ownerRoot: AbsolutePath;
}

export interface VolumeObservationProvider extends VolumeReservationRuntime {
  readonly endpointNamespace?: string;
  readonly runWitness?: (
    target: MountedVolumeTarget,
    command: readonly string[],
    readOnly: boolean,
  ) => Effect.Effect<ExecResult, ProviderError>;
  readonly runVolumeWitness?: (
    nativeName: string,
    command: readonly string[],
  ) => Effect.Effect<ExecResult, ProviderError>;
}

type WitnessTarget =
  | { readonly _tag: "mounted"; readonly target: MountedVolumeTarget }
  | { readonly _tag: "named" };

const Witness = Schema.Struct({
  version: Schema.Literal(1),
  generation: Schema.String.check(Schema.isUUID()),
  ownerRoot: AbsolutePath,
});

export const volumeObservationFailure = (
  providerId: string,
  operation = "observeVolume",
  context?: { readonly cause?: unknown; readonly status?: number },
) =>
  new VolumeOperationError({
    providerId,
    operation,
    message: `The provider could not prove the named volume mounted at the requested destination.${context?.status === undefined ? "" : ` HTTP status ${context.status}.`}`,
    ...(context?.cause === undefined ? {} : { cause: context.cause }),
    remediation:
      "Inspect the existing container and its mounts; do not mutate a volume inferred from the app name.",
  });

export const volumeCoordinationKey = Effect.fnUntraced(
  function* (provider: VolumeObservationProvider, name: string) {
    if (provider.endpointNamespace !== undefined)
      return JSON.stringify([`endpoint:${provider.endpointNamespace}`, name]);
    const request = provider.api.request;
    if (request) {
      const info = yield* request({ method: "GET", path: "/info" });
      if (info.status !== 200)
        return yield* Effect.fail(
          volumeObservationFailure(provider.providerId, "observeVolume", { status: info.status }),
        );
      const daemon = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(info.body);
      // Preserve endpoint-based locks and receipts above. Without an endpoint, Podman's
      // random compatibility ID is not a safe coordination key.
      const engine = isPodmanCompat(daemon)
        ? yield* makePodmanStorageIdentity(provider.api, "", { providerId: provider.providerId }).read()
        : dockerEngineIdentity(daemon, "");
      if (engine !== undefined) return JSON.stringify([engine.fingerprint, name]);
    }
    return undefined;
  },
  (effect, provider) =>
    Effect.catchTag(effect, "SchemaError", (cause) =>
      Effect.fail(volumeObservationFailure(provider.providerId, "observeVolume", { cause })),
    ),
);

const runWitness = Effect.fnUntraced(
  function* (
    provider: VolumeObservationProvider,
    volume: NativeVolume,
    witnessTarget: WitnessTarget,
    ownerRoot?: AbsolutePath,
  ) {
    const command = volumeWitnessCommand({
      root: witnessTarget._tag === "mounted" ? witnessTarget.target.destination : VOLUME_WITNESS_MOUNT,
      ...(ownerRoot === undefined
        ? { operation: "read" as const }
        : { operation: "adopt" as const, ownerRoot, generation: randomUUID() }),
    });
    const result =
      witnessTarget._tag === "mounted"
        ? yield* provider.runWitness?.(witnessTarget.target, command, ownerRoot === undefined) ??
            Effect.fail(volumeObservationFailure(provider.providerId))
        : yield* provider.runVolumeWitness?.(volume.Name, command) ??
            Effect.fail(volumeObservationFailure(provider.providerId));
    if (result.exitCode !== 0 || result.stdout.length > 8192) {
      return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NullOr(Witness)))(result.stdout);
  },
  (effect, provider) =>
    Effect.catchTag(effect, "SchemaError", (cause) =>
      Effect.fail(volumeObservationFailure(provider.providerId, "observeVolume", { cause })),
    ),
);

const supportsWitness = (volume: NativeVolume) =>
  volume.Driver === "local" && Object.keys(volume.Options ?? {}).length === 0;

export const resolveNativeVolumeIdentity = Effect.fn("RuntimeProvider.resolveNativeVolumeIdentity")(
  function* (provider: VolumeObservationProvider, volume: NativeVolume, witnessTarget?: WitnessTarget) {
    yield* requireAppVolume(provider, "observeVolume", volume.Name);
    const generation = volume.Labels?.[VOLUME_INSTANCE_LABEL];
    const ownerRoot = volume.Labels?.[VOLUME_OWNER_LABEL];
    if (generation !== undefined && ownerRoot !== undefined) {
      const key = yield* volumeCoordinationKey(provider, volume.Name);
      return {
        creationGeneration: generation,
        ...(key === undefined
          ? {}
          : {
              identity: yield* Schema.decodeUnknownEffect(VolumeIdentity)({
                coordinationKey: key,
                nativeName: volume.Name,
                generation,
                ownerRoot,
                origin: "created",
              }),
            }),
      };
    }
    if (witnessTarget === undefined || !supportsWitness(volume)) {
      return generation === undefined ? {} : { creationGeneration: generation };
    }
    const witness = yield* runWitness(provider, volume, witnessTarget);
    if (witness === null) return generation === undefined ? {} : { creationGeneration: generation };
    if (ownerRoot !== undefined && ownerRoot !== witness.ownerRoot) {
      return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    }
    if (generation !== undefined && generation !== witness.generation) {
      return yield* Effect.fail(volumeObservationFailure(provider.providerId));
    }
    const key = yield* volumeCoordinationKey(provider, volume.Name);
    return {
      ...(generation === undefined ? {} : { creationGeneration: generation }),
      ...(key === undefined
        ? {}
        : {
            identity: yield* Schema.decodeUnknownEffect(VolumeIdentity)({
              coordinationKey: key,
              nativeName: volume.Name,
              generation: witness.generation,
              ownerRoot: witness.ownerRoot,
              origin: "adopted",
            }),
          }),
    };
  },
  (effect, provider) =>
    Effect.catchTag(effect, "SchemaError", (cause) =>
      Effect.fail(volumeObservationFailure(provider.providerId, "observeVolume", { cause })),
    ),
);

export const adoptNativeVolumeWitness = (
  provider: VolumeObservationProvider,
  volume: NativeVolume,
  target: VolumeAdoptionTarget,
) => runWitness(provider, volume, { _tag: "mounted", target }, target.ownerRoot);
