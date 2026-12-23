import { mapFailures } from "@lando/sdk/command-result";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ContainerDisposition,
  type VolumeRemovalCounts,
  landoAppNetworkName,
  landoOwnedNetworkNames,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import type { EventService, ProviderError } from "@lando/sdk/services";
import { type Context, Effect } from "effect";

import type { AdoptionReceipt } from "../data-root-ownership.ts";
import type { LifecycleDialect } from "../dialect.ts";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { missingApi } from "../engine-errors.ts";
import type { HelperReclaimOptions } from "../helper-owner.ts";
import { inspectOwnedNativeId, isSharedNetwork, networkOwnershipLabels } from "../native-ownership.ts";
import { networkInUse } from "../orphaned-networks.ts";
import { redactDetails, redactorFor, withApiReason } from "../redact.ts";
import {
  SERVICE_STOP_CONCURRENCY,
  planServiceStops,
  runServiceStopSchedule,
} from "../service-stop-schedule.ts";
import { retainShutdownObservations } from "../stop-container.ts";
import { type SkippedVolume, deleteVolumeSnapshot } from "../teardown-volumes.ts";
import { disconnectGlobalAppContainers } from "./app-network-attachment.ts";
import { type ContainersResult, foldServiceStopOutcomes } from "./bring-down-report.ts";
import { planVolumeDeletions } from "./plan-volume-deletions.ts";
import {
  bringDownStaleServiceContainers,
  listLabeledServiceContainers,
  selectStaleServiceContainers,
} from "./stale-service-containers.ts";
import { stopService } from "./stop-service.ts";

type EventPublisher = Pick<Context.Service.Shape<typeof EventService>, "publish">;
type BringDownError = ProviderUnavailableError | ProviderInternalError;

const DESTROY_REMEDIATION =
  "Inspect the runtime with `lando doctor`, then run the same command again. Use `--volumes` to remove app-scoped volumes.";

const GLOBAL_DESTROY_REMEDIATION =
  "Run `lando global:status` to inspect global services, then run the same command again. If cleanup is still needed, run `lando global:destroy`; `--purge` also removes global service data volumes.";

const STOP_REMEDIATION = "Run `lando doctor` to inspect the runtime, then run the same command again.";

const GLOBAL_STOP_REMEDIATION =
  "Run `lando global:status` to inspect global services, then run the same command again.";

interface RemoveResult extends ContainersResult {
  readonly volumesRemoved: VolumeRemovalCounts;
  readonly skipped?: readonly SkippedVolume[];
}

export interface BringDownOptions {
  readonly api?: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
  readonly endpointNamespace?: string;
  readonly dialect?: LifecycleDialect;
  readonly eventService?: EventPublisher;
  readonly volumes?: boolean;
  /** Test seam for owner-aware helper reclamation. */
  readonly helperReclaim?: HelperReclaimOptions;
  readonly purgeCaches?: boolean;
  readonly adoptionReceipts?: readonly AdoptionReceipt[];
  readonly removeState?: boolean;
  /** Supplies dependency edges and remaining network users only, never extra services. */
  readonly recordedPlan?: AppPlanBase;
}

interface BringDownDeps {
  readonly api: EngineHttpApi;
  readonly options: BringDownOptions;
  readonly remediation: string;
}

const request = (
  deps: BringDownDeps,
  input: EngineHttpRequest,
): Effect.Effect<EngineHttpResponse, BringDownError> =>
  deps.api.request === undefined
    ? Effect.fail(missingApi(deps.options.ctx, "bringDown"))
    : deps.api.request(input);

const podmanFailure = (deps: BringDownDeps, operation: string, message: string, details?: unknown) =>
  new ProviderUnavailableError({
    providerId: deps.options.ctx.providerId,
    operation,
    message: withApiReason(message, details, redactorFor(deps.options.ctx)),
    remediation: deps.remediation,
    ...(details === undefined ? {} : { details: redactDetails(details, redactorFor(deps.options.ctx)) }),
  });

const removeNetwork = Effect.fnUntraced(function* (
  deps: BringDownDeps,
  plan: AppPlanBase,
  name: string,
  leaveInUse: boolean,
): Effect.fn.Return<boolean, BringDownError> {
  if (isSharedNetwork(plan, name)) return false;
  const id = yield* inspectOwnedNativeId(
    deps.api,
    {
      kind: "network",
      name,
      labels: networkOwnershipLabels(plan),
      receipts: deps.options.adoptionReceipts ?? [],
      legacy:
        plan.identity?.dataRoot !== undefined ||
        plan.networking?.authoredNetworks?.some((network) => network.name === name)
          ? "reject"
          : "accept",
    },
    deps.options.ctx,
  );
  if (id === undefined) return false;
  if (name === landoAppNetworkName(plan))
    yield* disconnectGlobalAppContainers({ api: deps.api, ctx: deps.options.ctx }, plan, id);
  return yield* request(deps, { method: "DELETE", path: `/networks/${encodeURIComponent(id)}` }).pipe(
    Effect.flatMap((response) => {
      if (response.status === 200 || response.status === 204) {
        return Effect.succeed(true);
      }
      if (response.status === 404 || (leaveInUse && networkInUse(response))) {
        return Effect.succeed(false);
      }
      return Effect.fail(
        podmanFailure(
          deps,
          "bringDown.network",
          `provider-${deps.options.ctx.providerId} network remove failed with HTTP ${response.status}.`,
          { name, body: response.body },
        ),
      );
    }),
  );
});

/**
 * Brings down every container this plan's services own: owned containers still carrying an earlier
 * name first, then each planned name inspected with the adoption receipts. Stale selection excludes
 * a container that carries its planned name, and receipts are deduplicated by native id, so no
 * container is reported twice.
 */
const bringDownServiceContainers = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  disposition: ContainerDisposition,
  input: {
    readonly api: EngineHttpApi;
    readonly ctx: ProviderErrorContext;
    readonly options: BringDownOptions;
  },
): Effect.fn.Return<ContainersResult, ProviderError> {
  const { api, ctx, options } = input;
  const containers = yield* listLabeledServiceContainers(api, ctx, plan.id);
  // Check for cycles before touching stale containers.
  const stops = planServiceStops(plan, options.recordedPlan);
  const stales = selectStaleServiceContainers(plan, ctx.providerId, containers, options.adoptionReceipts);
  const stale = yield* bringDownStaleServiceContainers(api, ctx, plan, { containers: stales, disposition });
  const outcomes = yield* runServiceStopSchedule(plan, {
    concurrency: SERVICE_STOP_CONCURRENCY,
    stops,
    stop: (service) => stopService(plan, service, { ...options, containers: disposition, api, ctx }),
  });
  return yield* foldServiceStopOutcomes(stale, outcomes, ctx);
});

const requireApi = (
  options: BringDownOptions,
): Effect.Effect<
  { readonly api: EngineHttpApi; readonly request: NonNullable<EngineHttpApi["request"]> },
  ProviderUnavailableError
> => {
  const api = options.api;
  const request = api?.request;
  return api === undefined || request === undefined
    ? Effect.fail(missingApi(options.ctx, "bringDown"))
    : Effect.succeed({ api, request });
};

/**
 * Stops every container this plan's services own and keeps each one. Networks, volumes, and applied
 * state are never touched, so the containers stay available to the next apply.
 */
export const stopAppContainers = Effect.fn("RuntimeProvider.stopAppContainers")(function* (
  plan: AppPlanBase,
  options: BringDownOptions,
): Effect.fn.Return<ContainersResult, ProviderError> {
  const { api } = yield* requireApi(options);
  const ctx = {
    ...options.ctx,
    remediation: plan.id === "global" ? GLOBAL_STOP_REMEDIATION : STOP_REMEDIATION,
  };
  return yield* bringDownServiceContainers(plan, "stop", { api, ctx, options });
});

/** Removes every container this plan's services own, then its networks and volumes as requested. */
export const bringDown = Effect.fn("RuntimeProvider.bringDown")(function* (
  plan: AppPlanBase,
  options: BringDownOptions,
): Effect.fn.Return<RemoveResult, ProviderError> {
  const { api, request } = yield* requireApi(options);
  const deps: BringDownDeps = {
    api,
    options,
    remediation: plan.id === "global" ? GLOBAL_DESTROY_REMEDIATION : DESTROY_REMEDIATION,
  };

  const stopCtx = { ...options.ctx, remediation: deps.remediation };
  const volumeRuntime = { ...options, ctx: stopCtx, request };
  const snapshot = yield* planVolumeDeletions(volumeRuntime, plan, options);
  const containers = yield* bringDownServiceContainers(plan, "remove", { api, ctx: stopCtx, options });
  const shutdownObservations = containers.shutdownObservations;
  let networkRemoved = false;
  // A scratch app created before scratch names moved to the `s--` namespace may still
  // hold its old slug-derived bridge and authored networks when the plan in hand was
  // replanned with the new names. Try the legacy names too; removeNetwork's ownership
  // labels (including the scratch marker) keep a same-named user network untouched.
  const legacyScratchNetworkNames = Object.hasOwn(plan.extensions, "@lando/core/scratch")
    ? [
        `lando-${plan.slug}`,
        ...(plan.networking?.authoredNetworks ?? [])
          .filter((network) => !network.external)
          .map((network) => `lando-${plan.slug}_${network.key}`),
      ]
    : [];
  for (const name of [...new Set([...landoOwnedNetworkNames(plan), ...legacyScratchNetworkNames])]) {
    const authored = plan.networking?.authoredNetworks?.find(
      (network) =>
        network.name === name ||
        (legacyScratchNetworkNames.includes(name) && `lando-${plan.slug}_${network.key}` === name),
    );
    const missing = Object.keys(authored?.members ?? {}).filter((member) => !(member in plan.services));
    // A selected teardown keeps a network its remaining siblings use. A partly failed start records
    // networks whose other members were never applied, and those have no sibling to keep.
    const recorded = options.recordedPlan?.services;
    if (missing.some((member) => recorded === undefined || member in recorded)) continue;
    // A container Lando does not own must not block replacing the global app or removing such a
    // leftover. Once the record goes too, nothing would name the network, so then it is an error.
    const leaveInUse =
      options.removeState === false &&
      (missing.length > 0 || (authored !== undefined && plan.id === "global"));
    const removed = yield* removeNetwork(deps, plan, name, leaveInUse).pipe(
      mapFailures((error) => retainShutdownObservations(error, shutdownObservations)),
    );
    networkRemoved = networkRemoved || removed;
  }
  const { volumesRemoved, skipped } = yield* deleteVolumeSnapshot(volumeRuntime, snapshot.candidates).pipe(
    mapFailures((error) =>
      error._tag === "ProviderUnavailableError" || error._tag === "ProviderInternalError"
        ? retainShutdownObservations(error, shutdownObservations)
        : error,
    ),
  );
  const retained = [...snapshot.skipped, ...skipped];

  return {
    changed: containers.changed || networkRemoved || volumesRemovedAny(volumesRemoved),
    receipts: containers.receipts,
    shutdownObservations,
    volumesRemoved,
    ...(retained.length === 0 ? {} : { skipped: retained }),
  };
});
