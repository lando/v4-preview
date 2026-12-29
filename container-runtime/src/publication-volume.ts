import { VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeLocator, VolumeRef } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { NativeVolumeSchema, type VolumeObservationProvider } from "./native-volume-identity.ts";
import { locateVolume } from "./volume-observation.ts";

interface LockedVolume {
  readonly ref: VolumeRef;
  readonly key: string;
  readonly name: string;
}

export interface HelperVolumeGuard {
  readonly name: string;
  readonly confirm: (
    client: VolumeObservationProvider,
    confirmEngine: Effect.Effect<void, ProviderError>,
  ) => Effect.Effect<void, ProviderError>;
}

export type PublicationVolume = ReturnType<typeof guardPublicationVolume>;

const recoveryAdvice =
  "Do not repeat the restore. Run `lando start` in the app that owns the volume, on the original engine, to finish recovery.";

const presenceFailure = (
  providerId: string,
  absent: boolean,
  options?: {
    readonly store?: string;
    readonly operation?: "locateVolume" | "observeVolume" | "restoreVolume";
    readonly journaled?: boolean;
  },
) => {
  if (options?.operation === "observeVolume") {
    return new VolumeOperationError({
      providerId,
      operation: "observeVolume",
      ...(options.store === undefined ? {} : { store: options.store }),
      message: absent
        ? "The container engine couldn't inspect the storage volume (HTTP 404)."
        : "Lando could not confirm that the storage volume still exists.",
      remediation: "Run `lando doctor` to check the container runtime, then retry.",
    });
  }
  if (options?.journaled === false) {
    return new VolumeOperationError({
      providerId,
      operation: "restoreVolume",
      ...(options.store === undefined ? {} : { store: options.store }),
      message: absent
        ? "The container engine couldn't inspect the storage volume (HTTP 404)."
        : "Lando could not confirm that the target volume still exists.",
      remediation: "Run `lando doctor` to check the container runtime, then retry.",
    });
  }
  return new VolumeOperationError({
    providerId,
    operation: "locateVolume",
    ...(options?.store === undefined ? {} : { store: options.store }),
    message: absent
      ? "The volume is missing and its recovery records must be settled before it can be recreated."
      : "Lando could not confirm that the volume awaiting recovery still exists.",
    remediation: absent
      ? recoveryAdvice
      : `Run \`lando doctor\` to check the container runtime. ${recoveryAdvice}`,
  });
};

/**
 * A transfer has no plan to prove ownership for settlement. Once presence is lost,
 * even its discard finalizer must not mount what might now be a replacement volume.
 */
export const guardPublicationVolume = (providerId: string, { ref, key, name }: LockedVolume) => {
  let refusal: VolumeOperationError | undefined;
  const requirePresent = Effect.fnUntraced(function* (locator: VolumeLocator) {
    if (refusal) return yield* refusal;
    const matches = locator.coordinationKey === key && locator.nativeName === name;
    if (matches && locator.presence === "present") return;
    refusal = presenceFailure(providerId, matches && locator.presence === "absent");
    return yield* refusal;
  });

  // The mounting client can differ from the one that located the volume for the lock.
  const confirm = Effect.fnUntraced(function* (
    client: VolumeObservationProvider,
    confirmEngine: Effect.Effect<void, ProviderError>,
  ) {
    if (refusal) return yield* refusal;
    yield* confirmEngine;
    const locator = yield* locateVolume(client, ref, { metadataOnly: true });
    yield* confirmEngine;
    yield* requirePresent(locator);
  });
  return { key, name, requirePresent, confirm } as const;
};

/**
 * Guard a mount that must never implicitly create a missing volume (such as a first
 * native restore without a predecessor, or recovery without an engine-bound journal).
 */
export const guardExistingVolume = (
  providerId: string,
  {
    store,
    name,
    operation,
    isJournaled,
  }: {
    readonly store: string;
    readonly name: string;
    readonly operation?: "locateVolume" | "observeVolume" | "restoreVolume";
    readonly isJournaled?: () => boolean;
  },
): HelperVolumeGuard => {
  let refusal: VolumeOperationError | undefined;
  const confirm = Effect.fnUntraced(function* (
    client: VolumeObservationProvider,
    confirmEngine: Effect.Effect<void, ProviderError>,
  ) {
    if (refusal) return yield* refusal;
    yield* confirmEngine;
    const request = client.api.request;
    const state =
      request === undefined
        ? ("unknown" as const)
        : yield* request({ method: "GET", path: `/volumes/${encodeURIComponent(name)}` }).pipe(
            Effect.flatMap((response) => {
              if (response.status === 404) return Effect.succeed("absent" as const);
              if (response.status !== 200) return Effect.succeed("unknown" as const);
              return Schema.decodeUnknownEffect(Schema.fromJsonString(NativeVolumeSchema))(
                response.body,
              ).pipe(
                Effect.map((volume) => (volume.Name === name ? ("present" as const) : ("unknown" as const))),
              );
            }),
            Effect.catch(() => Effect.succeed("unknown" as const)),
          );
    yield* confirmEngine;
    if (state === "present") return;
    refusal = presenceFailure(providerId, state === "absent", {
      store,
      ...(operation === undefined ? {} : { operation }),
      journaled: isJournaled === undefined ? true : isJournaled(),
    });
    return yield* refusal;
  });
  return { name, confirm };
};
