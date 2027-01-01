import { AppResolveError, FileSyncStopError } from "@lando/sdk/errors";
import { PostServiceStopEvent, PreServiceStopEvent } from "@lando/sdk/events";
import {
  type AppPlanBase,
  type AppRef,
  type ContainerBringDownReceipt,
  type ServiceName,
  type ServiceShutdownObservation,
  type StopAppResult,
  isDownRunStatus,
  isIdleRunStatus,
} from "@lando/sdk/schema";
import { EventService, type RuntimeProviderShape, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { routeOwnerFromPlan } from "../lifecycle/route-owner.ts";
import { republishRetainedRoutes } from "../lifecycle/route-withdrawal.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { type PendingStart, recordedStartCommand } from "./accelerated-start-record.ts";
import { preflightSelectedStopFileSync, quiesceSelectedStopFileSync } from "./file-sync.ts";
import { type OwnedContainer, actionableContainers, ownedContainers } from "./owned-containers.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";
import { retireUnusedGpgAgentWorker } from "./start-gpg-agent.ts";
import { retireUnusedHostProxyWorker } from "./start-host-proxy.ts";
import { retireUnusedSshAgentWorker } from "./start-ssh-agent.ts";
import { servicesTakenDown, withContainerReceipts } from "./stop-receipts.ts";

/** The services a stop selects; omitted and empty selections both mean the whole app. */
export const requestedStopServices = (
  options: { readonly services?: ReadonlyArray<ServiceName> } | undefined,
): ReadonlyArray<ServiceName> | undefined => {
  const services = options?.services;
  return services !== undefined && services.length > 0 ? services : undefined;
};

/** What a selected stop knows about the app before it observes the runtime. */
export interface SelectedStopEvidence {
  /** An unfinished accelerated start, which owns the sessions a stop would quiesce. */
  readonly journal: PendingStart | undefined;
  readonly rootExists: boolean;
  /** `unrecorded`: containers exist without an applied plan; retained data alone is `none`. */
  readonly record: "applied" | "unrecorded" | "none";
}

/**
 * The one rule set that refuses a selected stop. An unfinished start refuses first, for every
 * resolution, and names the command that finishes it. A missing app folder or containers without
 * an applied record refuse next: without applied route definitions, selected stop cannot tell
 * which routes to keep. Anything else may proceed.
 */
export const selectedStopRefusal = (
  evidence: SelectedStopEvidence,
): FileSyncStopError | AppResolveError | undefined => {
  if (evidence.journal !== undefined)
    return new FileSyncStopError({
      engineId: evidence.journal.engineId,
      sessionRef: evidence.journal.appId,
      message: "Selected stop cannot run while an accelerated start is unfinished.",
      remediation: `Run \`${recordedStartCommand(evidence.journal)}\` to finish the attempt, or \`lando stop\` without --service.`,
    });
  if (!evidence.rootExists || evidence.record === "unrecorded")
    return new AppResolveError({
      message: "Selected services can only be stopped while the app folder and its applied state both exist.",
      reason: "mismatch",
      detail: "provider-resources",
      remediation:
        "Run `lando stop` without --service; it stops the containers Lando can prove belong to this app.",
    });
  return undefined;
};

/**
 * Planned services with no writer left: no owned container, or one that is provably not executing.
 * A paused, restarting, departing, or unreadable container may still write, so it is not absent.
 */
export const absentPlannedServices = (
  plan: AppPlanBase,
  observed: ReadonlyArray<ServiceRuntimeInfo>,
): ReadonlySet<string> => {
  const present = new Set(
    ownedContainers(plan, observed)
      .filter((service) => !isIdleRunStatus(service.status))
      .map((service) => String(service.service)),
  );
  return new Set(Object.keys(plan.services).filter((name) => !present.has(name)));
};

const joinNames = (names: ReadonlyArray<string>): string => {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
};

const warnRunningDependents = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  stopped: ReadonlySet<string>,
  running: ReadonlySet<string>,
) {
  if (stopped.size === 0) return;
  for (const service of Object.values(plan.services)) {
    const name = String(service.name);
    if (!running.has(name)) continue;
    const dependencies = service.dependsOn
      .map((dependency) => String(dependency.service))
      .filter((dependency) => stopped.has(dependency));
    if (dependencies.length === 0) continue;
    yield* publishCommandWarnings([
      {
        code: "LANDO_DEPENDENCY_STOPPED",
        message: `${name} is still running and depends on ${joinNames(dependencies)}, which ${
          dependencies.length === 1 ? "was" : "were"
        } stopped.`,
        remediation: "Stop it too, or start the services it depends on.",
        context: { service: name, dependencies: dependencies.join(",") },
      },
    ]);
  }
});

/** A checkpoint can reconcile already-stopped services without authority to stop another container. */
export const prepareSelectedStopReconciliation = Effect.fnUntraced(function* (
  target: { readonly plan: AppPlanBase; readonly app: AppRef; readonly provider: RuntimeProviderShape },
  selected: ReadonlySet<string>,
  owned: readonly OwnedContainer[],
) {
  const { plan, app, provider } = target;
  const absentServices = absentPlannedServices(plan, owned);
  const up = new Set(
    owned.filter((service) => !isDownRunStatus(service.status)).map((service) => String(service.service)),
  );
  const remaining = new Set(
    Object.keys(plan.services).filter((name) => !absentServices.has(name) && !selected.has(name)),
  );
  const fileSync = yield* preflightSelectedStopFileSync(plan, app, selected, absentServices, provider);
  const checkStorage = fileSync.storage?.check ?? Effect.void;
  const keptRunning = new Set([...remaining].filter((name) => up.has(name)));
  const reconcile = Effect.gen(function* () {
    yield* checkStorage;
    if (routerEnabled(plan) && plan.routes.some((route) => selected.has(String(route.service)))) {
      yield* republishRetainedRoutes(
        plan.routes.filter((route) => keptRunning.has(String(route.service))),
        routeOwnerFromPlan(plan),
        [...selected],
      );
    }
    yield* quiesceSelectedStopFileSync(fileSync, provider, plan);
    const remainingPlan: AppPlanBase = {
      ...plan,
      services: Object.fromEntries(Object.entries(plan.services).filter(([name]) => remaining.has(name))),
    };
    yield* retireUnusedSshAgentWorker(remainingPlan, app, "stop");
    yield* retireUnusedGpgAgentWorker(remainingPlan, app, { forward: true }, "stop");
    yield* retireUnusedHostProxyWorker(remainingPlan, app, provider.capabilities, "stop");
  });
  return { up, keptRunning, checkStorage, reconcile };
});

/**
 * Stop only the validated selected services' containers and keep them, leftovers first because a
 * recorded service never depends on one. Sibling containers, named volumes, networking, and applied
 * state stay. The caller resolved the owning provider and observed its status before validation.
 */
export const stopSelectedAppServices = Effect.fn("AppOperation.stopSelection")(function* (
  services: ReadonlyArray<ServiceName>,
  target: ResolvedAppTarget,
  {
    applied,
    provider,
    runtimeState,
  }: {
    readonly applied: boolean;
    readonly provider: RuntimeProviderShape;
    readonly runtimeState: NonNullable<StopAppResult["runtimeState"]>;
  },
) {
  const events = yield* EventService;
  const { plan, app: ref } = target;
  const selected = new Set(services.map(String));
  const unchanged: StopAppResult = {
    app: plan.name,
    outcome: "unchanged",
    runtimeState,
    servicesStopped: [],
    servicesKeptRunning: [],
  };
  if (runtimeState === "idle") return unchanged;

  const observed = yield* provider.list({ app: plan.id, includeUnplanned: true });
  const owned = actionableContainers(plan, plan.services, observed);
  if (!applied) {
    const refusal = selectedStopRefusal({
      journal: undefined,
      rootExists: true,
      record: owned.length > 0 ? "unrecorded" : "none",
    });
    return refusal === undefined ? unchanged : yield* Effect.fail(refusal);
  }

  const stop = yield* prepareSelectedStopReconciliation({ plan, app: ref, provider }, selected, owned);

  const receipts: ContainerBringDownReceipt[] = [];
  const observationSources: Array<readonly ServiceShutdownObservation[] | undefined> = [];
  const stopOrder = [
    ...services.filter((name) => !Object.hasOwn(plan.services, name)),
    ...Object.values(plan.services)
      .map(({ name }) => name)
      .filter((name) => selected.has(name))
      .reverse(),
  ];
  for (const name of stopOrder) {
    const containers = owned.filter((observation) => observation.service === name);
    // A container with no process left has nothing to stop, so a repeated stop changes nothing.
    const idle = containers.filter((observation) => isIdleRunStatus(observation.status));
    for (const container of idle)
      receipts.push({
        service: name,
        containerId: container.containerId,
        action: "already-stopped",
      });
    const live = containers.filter((observation) => !isIdleRunStatus(observation.status));
    if (live.length === 0) continue;
    const lifecycle = { appRef: ref, serviceName: name, providerId: plan.provider };
    yield* events.publish(
      PreServiceStopEvent.make({
        eventName: "pre-service-stop",
        ...lifecycle,
        timestamp: DateTime.nowUnsafe(),
      }),
    );
    yield* stop.checkStorage;
    for (const container of live) {
      const { shutdownObservations, ...receipt } = yield* provider.bringDownObserved(container, "stop");
      observationSources.push(shutdownObservations);
      receipts.push(receipt);
    }
    yield* events.publish(
      PostServiceStopEvent.make({
        eventName: "post-service-stop",
        ...lifecycle,
        timestamp: DateTime.nowUnsafe(),
      }),
    );
  }

  const servicesStopped = servicesTakenDown(receipts);
  yield* warnRunningDependents(plan, new Set(servicesStopped), stop.keptRunning);
  yield* stop.reconcile;

  return withShutdownObservations(
    withContainerReceipts(
      {
        app: plan.name,
        outcome: servicesStopped.length > 0 ? ("stopped" as const) : ("unchanged" as const),
        runtimeState,
        servicesStopped,
        servicesKeptRunning: [...stop.up].filter((name) => !selected.has(name)).sort(),
      },
      receipts,
    ),
    ...observationSources,
  );
});
