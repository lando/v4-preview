import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import {
  AppId,
  type ContainerBringDownReceipt,
  type OwnedResourcesCleanupResult,
  type ServiceShutdownObservation,
  type VolumeRemovalCounts,
  addVolumeRemovalCounts,
  isIdleRunStatus,
  noVolumesRemoved,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { routerBackingServices } from "../global-app/routing.ts";
import { routeOwnerFromGlobalTeardown } from "../lifecycle/route-owner.ts";
import {
  type RouteWithdrawal,
  type RouteWithdrawalMode,
  reconcileDestroyedOwnerNetworks,
  withdrawOwnerRoutes,
} from "../lifecycle/route-withdrawal.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { observeAppliedRetirement, retireForeignAppliedTeardown } from "./forget-applied-record.ts";
import type { GlobalTeardown } from "./global-teardown.ts";
import { tearDownOrphans } from "./orphan-teardown.ts";
import { ownedCleanupChanged, prepareOwnedResourceTeardown } from "./owned-resource-teardown.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";
import { stopUnplannedContainers } from "./stop-unplanned.ts";

type GlobalResourceReceipt = {
  readonly changed: boolean;
  readonly services: ReadonlyArray<string>;
  readonly volumesRemoved: VolumeRemovalCounts;
  readonly skipped: NonNullable<OwnedResourcesCleanupResult["skipped"]>;
  readonly shutdownObservations?: readonly ServiceShutdownObservation[];
};

export const removeGlobalResources = Effect.fn("GlobalApp.removeResources")(function* (
  resolved: GlobalTeardown,
  {
    purge,
    ...options
  }: { readonly volumes: boolean; readonly removeState: boolean; readonly purge?: boolean },
  withdraw: (mode: RouteWithdrawalMode) => ReturnType<typeof withdrawOwnerRoutes> = (mode) =>
    withdrawOwnerRoutes(routeOwnerFromGlobalTeardown(resolved), mode),
) {
  if (
    resolved.explicit &&
    resolved.evidence.kind === "applied" &&
    resolved.evidence.plan.provider === resolved.provider.id &&
    (resolved.provider.readEngineIdentity !== undefined ||
      isPodmanStorageIdentity(resolved.evidence.plan.engineIdentity))
  ) {
    const { plan } = resolved.evidence;
    if (purge || !options.removeState) {
      yield* requireOwningEngine(resolved.provider, "global", [plan]);
    } else {
      const placement = yield* observeAppliedRetirement(plan, resolved.provider, "global");
      if (placement !== undefined) {
        const { forgotten, removed, withdrawal } = yield* retireForeignAppliedTeardown(placement, {
          volumes: options.volumes,
          withdraw,
          reconcile: reconcileDestroyedOwnerNetworks(routeOwnerFromGlobalTeardown(resolved)),
        });
        return {
          changed: forgotten || (removed !== undefined && ownedCleanupChanged(removed)),
          services: removed?.servicesRemoved ?? [],
          volumesRemoved: removed?.volumesRemoved ?? noVolumesRemoved,
          skipped: removed?.skipped ?? [],
          // Inventory cleanup and network reconciliation already ran, but the foreign plan
          // still cannot authorize releasing build output or removing its mounted copies.
          recordOnly: true as const,
          routes: withdrawal.kind,
        };
      }
    }
  }
  const evidence = resolved.evidence;
  const ownership = evidence.kind === "absent" ? [] : (evidence.ownership ?? []);
  const { cleanup, checkForget, forget, hasForeignClaims, hasForeignRetirement, recordOnly, storageFor } =
    yield* prepareOwnedResourceTeardown(ownership, resolved.paths.root, options, {
      owner: { kind: "global", id: AppId.make("global") },
      ...(resolved.explicit && !purge ? { forgetForeign: true } : {}),
    });
  const retiredOnly =
    resolved.explicit &&
    evidence.kind !== "applied" &&
    ownership.length > 0 &&
    ownership.every(({ providerId, appIds }) => appIds.every((id) => recordOnly(providerId, id))) &&
    (evidence.kind !== "orphans" ||
      evidence.groups.every(({ providerId, appId }) => recordOnly(providerId, appId)));
  // Keep retry evidence until withdrawal succeeds: forgetting can consume the foreign group,
  // and a mixed purge can consume the last connected group.
  let routes: RouteWithdrawal["kind"] | undefined;
  if (hasForeignRetirement || (resolved.explicit && purge && hasForeignClaims)) {
    yield* checkForget;
    let mode: RouteWithdrawalMode = retiredOnly ? "routes-only" : "defer-networks";
    if (evidence.kind === "applied" && options.removeState) {
      const { plan } = evidence;
      const router = Option.getOrUndefined(yield* Effect.serviceOption(RouterService));
      if (
        plan.provider === resolved.provider.id &&
        plan.engineIdentity !== undefined &&
        (resolved.provider.readEngineIdentity !== undefined ||
          resolved.provider.engineIdentity !== undefined) &&
        router?.removeRouteFiles !== undefined &&
        unavailableRouterReason(router) === undefined &&
        (plan.router?.id === undefined || plan.router.id === router.id)
      ) {
        const backing = routerBackingServices(plan, router.id);
        if (backing.length > 0 && backing.every((service) => Object.hasOwn(plan.services, service))) {
          // This verified teardown removes the router itself. No reload is needed before removal.
          yield* requireOwningEngine(resolved.provider, "global", [plan]);
          mode = "routes-only";
        }
      }
    }
    routes = (yield* withdraw(mode)).kind;
  }
  const disposition = { ...(retiredOnly ? { recordOnly: true as const } : {}), routes };
  yield* forget;
  const result: GlobalResourceReceipt = yield* Effect.gen(function* () {
    switch (resolved.evidence.kind) {
      case "applied": {
        const plan = resolved.evidence.plan;
        const destroyed = yield* resolved.provider.bringDown(
          { app: plan.id, plan },
          { containers: "remove", ...options },
        );
        switch (destroyed.kind) {
          case "stopped":
          case "no-op":
            return withShutdownObservations(
              {
                changed: false,
                services: [] as string[],
                volumesRemoved: { ...noVolumesRemoved },
                skipped: [],
              },
              destroyed.shutdownObservations,
            );
          case "removed":
            return withShutdownObservations(
              {
                changed: true,
                services: Object.values(plan.services)
                  .reverse()
                  .map((service) => String(service.name)),
                volumesRemoved: destroyed.volumesRemoved,
                skipped: destroyed.skipped ?? [],
              },
              destroyed.shutdownObservations,
            );
          default:
            return destroyed satisfies never;
        }
      }
      case "orphans": {
        const removed = yield* tearDownOrphans({
          root: resolved.paths.root,
          groups: resolved.evidence.groups,
          options: { volumes: options.volumes, purgeCaches: false },
          ownedCleanup: cleanup,
          disposition: { recordOnly, storageFor },
        });
        return withShutdownObservations(
          {
            changed:
              removed.services.length > 0 ||
              volumesRemovedAny(removed.volumesRemoved) ||
              removed.ownedChanged,
            services: removed.services,
            volumesRemoved: removed.volumesRemoved,
            skipped: removed.skipped ?? [],
          },
          removed.shutdownObservations,
        );
      }
      case "owned":
      case "absent":
        return { changed: false, services: [], volumesRemoved: { ...noVolumesRemoved }, skipped: [] };
      default:
        return resolved.evidence satisfies never;
    }
  });
  if (resolved.evidence.kind === "orphans") return { ...result, ...disposition };
  const removed = yield* cleanup;
  return withShutdownObservations(
    {
      changed: result.changed || ownedCleanupChanged(removed),
      services: [...new Set([...result.services, ...removed.servicesRemoved])],
      volumesRemoved: addVolumeRemovalCounts(result.volumesRemoved, removed.volumesRemoved),
      skipped: [...result.skipped, ...(removed.skipped ?? [])],
      ...disposition,
    },
    result.shutdownObservations,
  );
});

type GlobalStopReceipt = {
  readonly changed: boolean;
  readonly services: ReadonlyArray<string>;
  readonly volumesRemoved: VolumeRemovalCounts;
  readonly containers: ReadonlyArray<ContainerBringDownReceipt>;
  readonly shutdownObservations?: readonly ServiceShutdownObservation[];
};

const stopReceipt = (
  containers: ReadonlyArray<ContainerBringDownReceipt>,
  ...observations: Array<readonly ServiceShutdownObservation[] | undefined>
): GlobalStopReceipt => {
  const services = containers.flatMap((container) =>
    container.action === "stopped" ? [String(container.service)] : [],
  );
  return withShutdownObservations(
    {
      changed: services.length > 0,
      services: [...new Set(services)],
      volumesRemoved: { ...noVolumesRemoved },
      containers,
    },
    ...observations,
  );
};

/**
 * Stops the global app's containers and keeps them with their networks, volumes, applied state, and
 * ownership inventory, so pending container-removal obligations stay pending for a later destroy.
 */
export const stopGlobalResources = Effect.fn("GlobalApp.stopResources")(function* (resolved: GlobalTeardown) {
  switch (resolved.evidence.kind) {
    case "applied": {
      const plan = resolved.evidence.plan;
      const stopped = yield* resolved.provider.bringDown({ app: plan.id, plan }, { containers: "stop" });
      const unplanned = yield* stopUnplannedContainers(plan, resolved.provider);
      switch (stopped.kind) {
        case "stopped":
        case "removed":
          return stopReceipt(
            [...stopped.containers, ...unplanned.containers],
            stopped.shutdownObservations,
            unplanned.shutdownObservations,
          );
        case "no-op":
          return stopReceipt(
            unplanned.containers,
            stopped.shutdownObservations,
            unplanned.shutdownObservations,
          );
        default:
          return stopped satisfies never;
      }
    }
    case "orphans": {
      // No plan accounts for these containers, so each is stopped by the identity the provider observed.
      const registry = yield* RuntimeProviderRegistry;
      const containers: ContainerBringDownReceipt[] = [];
      const observations: Array<readonly ServiceShutdownObservation[] | undefined> = [];
      for (const group of resolved.evidence.groups) {
        const provider = yield* registry.select(group.providerId);
        for (const service of group.services) {
          if (isIdleRunStatus(service.status)) continue;
          const { shutdownObservations, ...receipt } = yield* provider.bringDownObserved(service, "stop");
          containers.push(receipt);
          observations.push(shutdownObservations);
        }
      }
      return stopReceipt(containers, ...observations);
    }
    case "owned":
    case "absent":
      return stopReceipt([]);
    default:
      return resolved.evidence satisfies never;
  }
});
