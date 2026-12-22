import type { InfoAppError, InfoAppOptions, InfoAppResult } from "@lando/sdk/app";
import { type AppPlanBase, ServiceInfoConsistent, serviceAppMount } from "@lando/sdk/schema";
import {
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { hostProxyPlanExtension } from "../subsystems/host-proxy/plan-extension.ts";
import { hostProxyEligibleServices } from "../subsystems/host-proxy/worker-service-plan.ts";
import { collectObservedConnections, collectPlanObservations } from "./connection-collector.ts";
import { isSameInfoAppliedStateFailure, observeInfoAppliedState } from "./info-applied-state.ts";
import { type InfoCreateConfigSource, projectCreateConfig } from "./info-create-config.ts";
import { projectFileSyncInfo } from "./info-file-sync.ts";
import { projectServiceObservation } from "./info-probes.ts";
import { serviceInfoMetadata } from "./info-service-metadata.ts";
import { projectServiceMounts } from "./info-storage.ts";
import { labelsProveOwner } from "./owned-containers.ts";
import { primaryRouteUrl } from "./service-routes.ts";
import { selectInfoPlan, validateRequested } from "./service-selection.ts";

const unknownFileSyncPolicy = {
  mode: "unknown" as const,
  reason: "unknown" as const,
  services: [] as const,
};

const observedStartedAt = (runtime: Pick<ServiceRuntimeInfo, "lastStartedAt">): string | undefined =>
  runtime.lastStartedAt === undefined
    ? undefined
    : Option.getOrUndefined(Option.map(DateTime.make(runtime.lastStartedAt), DateTime.formatIso));

export interface InfoForPlanOptions {
  readonly plannedPolicy?: AppPlanBase | null;
  readonly appName?: string;
  readonly desiredOnly?: ReadonlySet<string>;
  readonly removedFromLandofile?: ReadonlySet<string>;
  readonly requested?: InfoAppOptions["services"];
  readonly kind?: "user" | "global";
  readonly resolvedApplied?: AppPlanBase | null;
  readonly createConfig?: InfoCreateConfigSource;
}

/**
 * The public info result plus the services whose container the same inspection pass saw exit.
 * Public `stopped` also covers absent, created, dead, and removing containers.
 */
export interface InfoObservations {
  readonly result: InfoAppResult;
  readonly exited: ReadonlySet<string>;
}

export const observeInfoForPlan = Effect.fn("AppOperation.infoForPlan")(function* (
  plan: AppPlanBase,
  completionPlan: AppPlanBase,
  options: InfoForPlanOptions,
): Effect.fn.Return<InfoObservations, InfoAppError, RuntimeProviderRegistry> {
  const { createConfig, removedFromLandofile, desiredOnly } = options;
  const kind = options.kind ?? "user";
  const registry = yield* RuntimeProviderRegistry;
  const { applied, appliedStateIssue } = yield* observeInfoAppliedState(
    completionPlan,
    kind,
    options.resolvedApplied,
  );
  const provider = yield* registry.select(plan);
  yield* requireOwningEngine(provider, kind, [applied]);
  const describingProvider =
    createConfig === undefined ||
    createConfig.desired === null ||
    createConfig.desired.provider === plan.provider
      ? provider
      : yield* registry.select(createConfig.desired);
  const observingProvider: RuntimeProviderShape =
    appliedStateIssue === undefined
      ? provider
      : {
          ...provider,
          inspect: (target) =>
            provider.inspect(target).pipe(
              Effect.catchIf(
                (failure) => isSameInfoAppliedStateFailure(failure, appliedStateIssue, plan.provider),
                () =>
                  Effect.succeed({
                    app: target.app,
                    service: target.service,
                    providerId: plan.provider,
                    status: "unknown" as const,
                    publications: { status: "unknown" as const },
                  }),
              ),
            ),
        };
  const observations = yield* collectPlanObservations(plan, completionPlan, observingProvider);
  const absentRemoved = new Set(
    observations
      .filter((observed) => removedFromLandofile?.has(observed.name) && observed.runtime.status === "absent")
      .map(({ name }) => name),
  );
  if (absentRemoved.size > 0 && options.requested !== undefined) {
    const unobservedRemoved = Object.values(completionPlan.services)
      .filter(({ name }) => removedFromLandofile?.has(name) && !Object.hasOwn(plan.services, name))
      .map(({ name }) => name);
    if (unobservedRemoved.length > 0) {
      const remainingPlan = yield* selectInfoPlan(completionPlan, unobservedRemoved);
      const remaining = yield* collectPlanObservations(remainingPlan, completionPlan, observingProvider);
      for (const observed of remaining) {
        if (observed.runtime.status === "absent") absentRemoved.add(observed.name);
      }
    }
    yield* validateRequested(
      {
        ...completionPlan,
        services: Object.fromEntries(
          Object.entries(completionPlan.services).filter(([name]) => !absentRemoved.has(name)),
        ),
      },
      options.requested,
    );
  }
  const rows = yield* collectObservedConnections(
    plan,
    observations.filter(({ name }) => !absentRemoved.has(name)),
  );
  // The service URL follows the routes Lando last applied, as `{{ services.<name>.url }}` does; an
  // unreadable applied state leaves that unknown, and a disabled router publishes no URL.
  const urlPlan = appliedStateIssue === undefined ? (applied ?? plan) : undefined;
  const urlRoutes = urlPlan !== undefined && routerEnabled(urlPlan) ? urlPlan.routes : [];
  const services = rows.map((row) => {
    const service = Object.values(plan.services).find((service) => String(service.name) === row.name);
    if (service === undefined) throw new TypeError(`Missing service plan for ${row.name}`);
    const observed = observations.find((candidate) => candidate.name === row.name);
    if (observed === undefined) throw new TypeError(`Missing observation for ${row.name}`);
    const plannedOnly = desiredOnly?.has(row.name) === true;
    const mounts = plannedOnly ? undefined : projectServiceMounts(plan, service, observed.runtime);
    const appMount = serviceAppMount(service);
    const url = plannedOnly ? undefined : primaryRouteUrl(urlRoutes, row.name, row.routes);
    const stop = plannedOnly ? undefined : observed.runtime.stop;
    const hasObservedContainer = !plannedOnly && observed.runtime.status !== "absent";
    const restartCount = hasObservedContainer ? observed.runtime.restartCount : undefined;
    const startedAt = hasObservedContainer ? observedStartedAt(observed.runtime) : undefined;
    return ServiceInfoConsistent.make({
      ...serviceInfoMetadata(plan, service, provider.capabilities),
      ...projectServiceObservation(service, observed, provider.capabilities.serviceHealth),
      ...(observed.runtime.parked === true ? { parked: true as const } : {}),
      ...(removedFromLandofile?.has(row.name) ? { removedFromLandofile: true as const } : {}),
      ...(plannedOnly &&
      observed.state === "stopped" &&
      observed.runtime.status !== "absent" &&
      !labelsProveOwner(plan, observed.runtime)
        ? { status: "unknown" as const }
        : {}),
      connections: plannedOnly ? [] : row.connections,
      routes: plannedOnly ? [] : row.routes,
      ...(url === undefined ? {} : { url }),
      ...(mounts === undefined ? {} : { mounts }),
      ...(appMount === undefined ? {} : { appMount }),
      ...(stop === undefined ? {} : { stop }),
      ...(restartCount === undefined ? {} : { restartCount }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(createConfig === undefined
        ? {}
        : { createConfig: projectCreateConfig(createConfig, describingProvider, row.name) }),
    });
  });

  const hostProxy =
    hostProxyEligibleServices(plan).length === 0
      ? undefined
      : (hostProxyPlanExtension(plan) ?? { runLando: { availability: "available" as const } });
  // selectInfoPlan returns the original plan only for an unscoped view.
  const selectedServices = plan === completionPlan ? undefined : Object.keys(plan.services);
  const appName = options.appName ?? plan.name;
  const dataName = plan.identity?.dataName ?? plan.name;
  const plannedPolicy = options.plannedPolicy === undefined ? completionPlan : options.plannedPolicy;
  const fileSync =
    appliedStateIssue !== undefined
      ? {
          ...projectFileSyncInfo(plannedPolicy ?? undefined, undefined, selectedServices),
          applied: unknownFileSyncPolicy,
          pendingChange: false,
        }
      : projectFileSyncInfo(plannedPolicy ?? undefined, applied, selectedServices);
  const exited = new Set(
    observations
      .filter(({ name, runtime }) => runtime.status === "exited" && desiredOnly?.has(name) !== true)
      .map(({ name }) => name),
  );
  return {
    result: {
      app: appName,
      ...(dataName === appName ? {} : { dataName }),
      services,
      fileSync,
      ...(appliedStateIssue === undefined ? {} : { appliedStateIssue }),
      ...(hostProxy === undefined ? {} : { hostProxy }),
    },
    exited,
  };
});
