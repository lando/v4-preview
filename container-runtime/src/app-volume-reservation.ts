import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import type { DataPlaneApiClient } from "./data-plane.ts";
import { dockerEngineIdentity, isPodmanCompat } from "./engine-identity.ts";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "./podman/storage-identity.ts";

export interface VolumeReservationRuntime {
  readonly providerId: string;
  readonly api: Pick<DataPlaneApiClient, "info" | "request">;
  /** A native Podman dialect or a selected Podman storage-marker port. */
  readonly podman?: boolean;
}

export const VOLUME_RESERVATION_OPERATION = "volume-reservation";

export const isReservedVolume = Effect.fnUntraced(function* (
  runtime: VolumeReservationRuntime,
  name: string,
) {
  if (name !== PODMAN_STORAGE_IDENTITY_VOLUME) return false;
  if (runtime.podman === true) return true;
  // Only this name needs daemon classification. Never infer Docker from an absent or invalid marker.
  const { info, request } = runtime.api;
  const inspect =
    info ??
    request?.({ method: "GET", path: "/info" }).pipe(
      Effect.flatMap(({ status, body }) =>
        status === 200
          ? Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(body)
          : Effect.succeed(undefined),
      ),
    );
  if (inspect !== undefined) {
    const observed = yield* Effect.result(inspect);
    if (Result.isSuccess(observed)) {
      if (isPodmanCompat(observed.success)) return true;
      if (dockerEngineIdentity(observed.success, "") !== undefined) return false;
    }
  }
  return yield* new ProviderUnavailableError({
    providerId: runtime.providerId,
    operation: VOLUME_RESERVATION_OPERATION,
    message: `Lando could not determine whether volume "${name}" is reserved for Podman storage identity.`,
    remediation: "Check the container engine connection with `lando doctor`, then retry.",
    details: { store: name },
  });
});

export const requireAppVolume = (runtime: VolumeReservationRuntime, operation: string, name: string) =>
  isReservedVolume(runtime, name).pipe(
    Effect.flatMap((reserved) =>
      reserved
        ? Effect.fail(
            new VolumeOperationError({
              providerId: runtime.providerId,
              operation,
              store: name,
              message: `Volume "${name}" is reserved for Podman storage identity.`,
              remediation: "Use a different name for application and helper volumes.",
            }),
          )
        : Effect.void,
    ),
  );

export const requireAppVolumePlan = (
  runtime: VolumeReservationRuntime,
  operation: string,
  plan: AppPlanBase,
) =>
  plan.stores.some(({ name }) => name === PODMAN_STORAGE_IDENTITY_VOLUME) ||
  Object.values(plan.services).some(({ mounts }) =>
    mounts.some((mount) => mount.type === "volume" && mount.store === PODMAN_STORAGE_IDENTITY_VOLUME),
  )
    ? requireAppVolume(runtime, operation, PODMAN_STORAGE_IDENTITY_VOLUME)
    : Effect.void;

// Keep the other ownership evidence from earlier plans without claiming or adopting the marker.
export const priorAppVolumes = (runtime: VolumeReservationRuntime, previous: AppPlanBase | undefined) =>
  previous?.stores.some(({ name }) => name === PODMAN_STORAGE_IDENTITY_VOLUME)
    ? isReservedVolume(runtime, PODMAN_STORAGE_IDENTITY_VOLUME).pipe(
        Effect.map((reserved) =>
          reserved
            ? {
                ...previous,
                stores: previous.stores.filter(({ name }) => name !== PODMAN_STORAGE_IDENTITY_VOLUME),
              }
            : previous,
        ),
      )
    : Effect.succeed(previous);

export const requireBorrowableVolumeNames = (
  runtime: VolumeReservationRuntime,
  operation: string,
  inspection: {
    readonly mounts: readonly { readonly Type: string; readonly Name?: string }[] | undefined;
    readonly missing: () => ProviderUnavailableError | VolumeOperationError;
  },
) => {
  const { mounts, missing } = inspection;
  if (mounts === undefined) return runtime.podman === true ? Effect.fail(missing()) : Effect.void;
  const first = mounts.find(
    ({ Type, Name }) =>
      Type === "volume" && (Name === PODMAN_STORAGE_IDENTITY_VOLUME || (runtime.podman === true && !Name)),
  );
  if (first === undefined) return Effect.void;
  return first.Name ? requireAppVolume(runtime, operation, first.Name) : Effect.fail(missing());
};
