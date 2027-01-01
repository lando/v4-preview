import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppId,
  type OwnedResourcesCleanupResult,
  type PhysicalVolumeLockTier,
  noVolumesRemoved,
} from "@lando/sdk/schema";
import { type ProviderError, StateStore, VolumeReceipts } from "@lando/sdk/services";
import { isNewerVersionStoreError } from "@lando/state-store";
import { withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Context, Effect, Option, Result, Schema } from "effect";
import { VOLUME_RESERVATION_OPERATION, isReservedVolume } from "./app-volume-reservation.ts";
import type { DataPlaneApiClient } from "./data-plane.ts";
import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import { volumeInUseMessage, volumeInUseRemediation } from "./ephemeral-data-helpers.ts";
import type { HelperReclaimOptions } from "./helper-owner.ts";
import { STORE_LABEL, VOLUME_INSTANCE_LABEL } from "./labels.ts";
import { NativeVolumeSchema, volumeCoordinationKey } from "./native-volume-identity.ts";
import type { VolumeSelectorClass } from "./podman/volume-prune.ts";
import { redactDetails, redactorFor } from "./redact.ts";
import { hasSharedCacheOwnership, sharedCacheCreator } from "./volume-ownership.ts";
import { removeExactVolume, teardownRemovalError, teardownVolumeFailure } from "./volume-removal.ts";
import { isVolumeCleanupPending, teardownRemovalEngine } from "./volume-removal-engine.ts";

export interface TeardownVolumeRuntime {
  readonly podman?: boolean;
  readonly api?: Pick<DataPlaneApiClient, "request" | "info">;
  readonly request: (request: EngineHttpRequest) => Effect.Effect<EngineHttpResponse, ProviderError>;
  readonly ctx: ProviderErrorContext;
  readonly endpointNamespace?: string;
  readonly helperReclaim?: HelperReclaimOptions;
}

export interface VolumeDeletion {
  readonly appId: AppId;
  readonly name: string;
  readonly volumeClass: VolumeSelectorClass;
  readonly shared: boolean;
  readonly ownerRoot: AbsolutePath;
  readonly tier?: PhysicalVolumeLockTier | undefined;
  readonly matches: (labels: Readonly<Record<string, string>>) => boolean;
}

export type SkippedVolume = NonNullable<OwnedResourcesCleanupResult["skipped"]>[number];

export const PlanfulVolumeCoverage = Context.Reference<
  | {
      readonly provider: string;
      readonly app: AppId;
    }
  | undefined
>("@lando/container-runtime/PlanfulVolumeCoverage", { defaultValue: () => undefined });

export const matchesSharedCache = (
  providerId: string,
  name: string,
  labels: Readonly<Record<string, string>>,
) => labels[STORE_LABEL] === name && hasSharedCacheOwnership(labels, providerId);

const volumePath = (name: string): EngineHttpRequest["path"] => `/volumes/${encodeURIComponent(name)}`;

const inspect = Effect.fnUntraced(function* (runtime: TeardownVolumeRuntime, name: string) {
  const response = yield* runtime.request({ method: "GET", path: volumePath(name) });
  if (response.status === 404) return undefined;
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(NativeVolumeSchema))(response.body);
  if (response.status !== 200 || Option.isNone(decoded) || decoded.value.Name !== name)
    return yield* teardownVolumeFailure(runtime.ctx, `Could not inspect volume ${name}.`, response);
  return decoded.value.Labels ?? {};
});

export const snapshotVolumeDeletion = Effect.fnUntraced(function* (
  runtime: TeardownVolumeRuntime,
  deletion: VolumeDeletion,
  listedLabels?: Readonly<Record<string, string>>,
) {
  const reservation = yield* isReservedVolume(
    { ...runtime, api: runtime.api ?? runtime, providerId: runtime.ctx.providerId },
    deletion.name,
  ).pipe(Effect.result);
  if (Result.isFailure(reservation)) {
    if (!deletion.shared) return yield* reservation.failure;
    return { kind: "skipped", skip: skippedCacheRemoval(deletion, reservation.failure) } as const;
  }
  if (reservation.success) return { kind: "reserved" } as const;
  const labels = listedLabels ?? (yield* inspect(runtime, deletion.name));
  if (labels === undefined) return { kind: "absent" } as const;
  const generation = labels[VOLUME_INSTANCE_LABEL];
  if (!generation || !deletion.matches(labels)) return { kind: "unverified", labels } as const;
  const key = yield* volumeCoordinationKey(
    { ...runtime, api: runtime, providerId: runtime.ctx.providerId },
    deletion.name,
  );
  if (key === undefined)
    return yield* teardownVolumeFailure(
      runtime.ctx,
      `Could not identify the endpoint for volume ${deletion.name}.`,
    );
  return { kind: "candidate", candidate: { ...deletion, generation, key } } as const;
});

export type VolumeDeletionCandidate = Extract<
  Effect.Success<ReturnType<typeof snapshotVolumeDeletion>>,
  { kind: "candidate" }
>["candidate"];

const deleteCandidate = Effect.fnUntraced(function* (
  runtime: TeardownVolumeRuntime,
  candidate: VolumeDeletionCandidate,
) {
  const { name, shared } = candidate;
  const recheck = inspect(runtime, name).pipe(
    Effect.map((labels) =>
      labels === undefined
        ? ("absent" as const)
        : labels[VOLUME_INSTANCE_LABEL] === candidate.generation && candidate.matches(labels)
          ? ("matches" as const)
          : ("differs" as const),
    ),
  );
  const redactor = redactorFor(runtime.ctx);
  const outcome = yield* removeExactVolume(
    {
      reservation: { ...runtime, api: runtime.api ?? runtime, providerId: runtime.ctx.providerId },
      request: runtime.request,
      providerId: runtime.ctx.providerId,
      redactor,
      ...(runtime.helperReclaim === undefined ? {} : { helperReclaim: runtime.helperReclaim }),
    },
    { name, recheck, reclaimStaleHolders: !shared },
  ).pipe(mapFailures((error) => teardownRemovalError(runtime.ctx, error)));
  switch (outcome.outcome) {
    case "removed":
    case "absent":
    case "changed":
      return outcome.outcome;
    case "in-use":
      if (shared) return "in use" as const;
      return yield* new ProviderUnavailableError({
        providerId: runtime.ctx.providerId,
        operation: "bringDown.volume",
        message: volumeInUseMessage(
          `Volume ${name} could not be removed.`,
          outcome.holders,
          outcome.response,
          redactor,
        ),
        remediation: volumeInUseRemediation(redactor),
        details: redactDetails(
          { name, status: outcome.response.status, body: outcome.response.body },
          redactor,
        ),
      });
    default:
      return outcome satisfies never;
  }
});

export const skippedVolume = (volume: VolumeDeletion, reason: string): SkippedVolume => ({
  appId: volume.appId,
  kind: "volume",
  resource: volume.name,
  reason,
});

export const skippedSharedCache = (
  volume: VolumeDeletion,
  providerId: string,
  labels: Readonly<Record<string, string>>,
): SkippedVolume => {
  const creator = labels[STORE_LABEL] === volume.name ? sharedCacheCreator(labels) : undefined;
  if (creator !== undefined && creator !== providerId)
    return skippedVolume(
      volume,
      `shared cache was created by provider ${creator}. Use that provider to purge it`,
    );
  return skippedVolume(volume, "shared cache ownership could not be verified");
};

/** The skip fields that keep a protecting failure's tag and remediation in machine output. */
export const protectedSkip = (error: ProviderError) => {
  const { _tag: errorTag, message: reason, remediation } = error;
  return { reason, errorTag, remediation };
};

export const skippedCacheRemoval = (volume: VolumeDeletion, error?: ProviderError | StateStoreError) => {
  if (
    error?._tag === "VolumeOperationError" ||
    (error?._tag === "ProviderUnavailableError" && error.operation === VOLUME_RESERVATION_OPERATION)
  ) {
    // Human destroy summaries print only the reason and supply the final period.
    const reason = isNewerVersionStoreError(error.cause) ? error.remediation : error.message;
    return { ...protectedSkip(error), ...skippedVolume(volume, reason.replace(/\.$/u, "")) };
  }
  const busy = error?._tag === "StateStoreError" && error.lockFailure === "timeout";
  return skippedVolume(volume, busy ? "in use" : "shared cache could not be safely removed");
};

export const deleteVolumeSnapshot = Effect.fnUntraced(function* (
  runtime: TeardownVolumeRuntime,
  snapshot: ReadonlyArray<VolumeDeletionCandidate>,
) {
  const volumesRemoved = { ...noVolumesRemoved };
  const removed: string[] = [];
  const retired = new Set<string>();
  const skipped: SkippedVolume[] = [];
  if (snapshot.length === 0) return { volumesRemoved, retired, skipped };
  const state = yield* Effect.serviceOption(StateStore);
  const receipts = Option.getOrUndefined(yield* Effect.serviceOption(VolumeReceipts));
  const work = (candidates: ReadonlyArray<VolumeDeletionCandidate>) => {
    if (Option.isNone(state))
      return Effect.fail(
        teardownVolumeFailure(runtime.ctx, "Volume deletion requires the physical volume lock service."),
      );
    return withPhysicalVolumeLocks(
      state.value,
      candidates.map(({ key, name, tier }) => ({
        key,
        name,
        mode: "exclusive",
        resource: `volume ${name}`,
        ...(tier === undefined ? {} : { tier }),
      })),
      Effect.forEach(
        candidates,
        Effect.fnUntraced(function* (candidate) {
          const { key: coordinationKey, name: nativeName, generation, ownerRoot } = candidate;
          const identity = { coordinationKey, nativeName, generation, ownerRoot, origin: "created" as const };
          const engine = yield* teardownRemovalEngine(runtime, identity);
          const outcome = yield* engine.run((live) => deleteCandidate(live, candidate));
          switch (outcome) {
            case "removed":
            case "absent":
              if (outcome === "removed") {
                volumesRemoved[candidate.volumeClass] += 1;
                removed.push(nativeName);
              }
              yield* engine.settle(outcome, receipts?.settleGone(identity) ?? Effect.void, removed);
              retired.add(candidate.name);
              break;
            case "changed":
              skipped.push(skippedVolume(candidate, "volume changed after enumeration"));
              break;
            case "in use":
              skipped.push(skippedVolume(candidate, "in use"));
              break;
            default:
              return outcome satisfies never;
          }
        }),
        { discard: true },
      ),
    );
  };
  const appVolumes = snapshot.filter((candidate) => !candidate.shared);
  if (appVolumes.length > 0)
    yield* work(appVolumes).pipe(
      mapFailures((error) => {
        if (!(error instanceof StateStoreError)) return error;
        return new ProviderUnavailableError({
          providerId: runtime.ctx.providerId,
          operation: "bringDown.volume",
          message: `Could not acquire the volume locks: ${error.message}`,
          remediation: error.reason === "newer-version" ? error.remediation : runtime.ctx.remediation,
          cause: error,
        });
      }),
    );
  // Shared cache contention must not prevent app-volume cleanup or another cache's purge.
  for (const candidate of snapshot
    .filter((volume) => volume.shared)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    const skip = (error: ProviderError | StateStoreError) =>
      Effect.sync(() => skipped.push(skippedCacheRemoval(candidate, error)));
    yield* work([candidate]).pipe(
      Effect.catchTag("StateStoreError", skip),
      Effect.catchIf((error) => !isVolumeCleanupPending(error), skip),
    );
  }
  return { volumesRemoved, retired, skipped };
});
