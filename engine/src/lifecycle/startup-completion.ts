import { mapFailures } from "@lando/sdk/command-result";
import { AppPlacementError, type GlobalAppError, ScratchAppError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type RouterConfig,
  type ServiceContainerChange,
  type ServicePlan,
  isDownRunStatus,
} from "@lando/sdk/schema";
import type { BuildOrchestrator, RouterServiceShape } from "@lando/sdk/services";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { Effect } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { verifyGlobalConsumerAdmission } from "../operations/global-consumer-lease.ts";
import { observeServices } from "../operations/service-observation.ts";
import { waitForServiceReadiness } from "../operations/service-readiness.ts";
import { filteredPlan } from "../operations/service-selection.ts";
import { flushPreparedFileSyncSessions, startFileSyncSessions } from "../operations/start-file-sync.ts";
import { withRoutesStartProgress } from "../operations/start-progress-phases.ts";
import { withActivationObservations } from "../services/build-app-observation.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { routeOwnerFromPlan } from "./route-owner.ts";
import { type PreparedRouteUrls, verifyPublishedRouteUrls } from "./route-url-bindings.ts";
import { omittedRetainedRoutesWarning, partitionServableRetainedRoutes } from "./route-withdrawal.ts";
import { reconcileRouterAppNetworks } from "./router-networks.ts";
import { applyAppRoutes, publishAppRoutes } from "./routes.ts";
import { completeGlobalGroups } from "./startup-completion-groups.ts";

type Readiness = Parameters<typeof waitForServiceReadiness>[0];
type UserCompletion = Readiness & {
  readonly routeUrls?: PreparedRouteUrls | undefined;
  readonly wave?: { readonly plan: AppPlanBase; readonly index: number };
  readonly builds: typeof BuildOrchestrator.Service;
  readonly router: RouterServiceShape;
  readonly events: ProgressEmitter;
  readonly landofileRouter?: RouterConfig;
  readonly forceAppBuild?: boolean;
};
type UserStart = UserCompletion & { readonly policy: "user-start" };
type Selected = UserCompletion & {
  readonly policy: "selected" | "selected-start";
  readonly selectedPlan: AppPlanBase;
  /**
   * The composed route table, including unselected applied routes. Completion publishes only the
   * routes of services that are up; the applied record keeps the whole table.
   */
  readonly routePlan: AppPlanBase;
};
type Intermediate = { readonly policy: "user-wave"; readonly request: UserStart | Selected };
type EnsureGlobal = Readiness & { readonly policy: "ensure-global" };
type Scratch = Readiness & {
  readonly routeUrls?: PreparedRouteUrls | undefined;
  readonly policy: "scratch";
  readonly id: string;
  readonly router: RouterServiceShape;
  readonly landofileRouter?: RouterConfig;
};
export type GlobalGroups<E> = {
  readonly policy: "global-groups";
  readonly operation: "start" | "rebuild";
  readonly beforeRoutes?: Effect.Effect<void, GlobalAppError>;
  readonly provider: Readiness["provider"];
  readonly router: RouterServiceShape;
  readonly outcome: {
    readonly builtPlan: AppPlanBase;
    readonly services: ReadonlyArray<ServicePlan>;
    readonly changes: Readonly<Record<string, ServiceContainerChange>>;
    readonly credentialUnready?: Readiness["credentialUnready"];
    readonly failures: ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly error: E }>;
  };
  readonly signal?: AbortSignal;
};

const completeAppBuild = Effect.fn("StartupCompletion.appBuild")(function* (request: UserStart | Selected) {
  const selected = request.policy === "user-start" ? request.plan : request.selectedPlan;
  const plan = request.wave?.plan ?? selected;
  // A relaunch resumes all selected sessions once. Later prepare jobs may have written again.
  if (request.policy === "selected" && !request.wave?.index)
    yield* startFileSyncSessions(selected, request.events);
  else yield* flushPreparedFileSyncSessions(plan);
  yield* withBuildProvider(
    withActivationObservations(
      request.builds.buildApp(plan, {
        ...(request.forceAppBuild === true ? { force: true } : {}),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }),
      request.initial,
      request.wave === undefined
        ? undefined
        : {
            plan:
              request.initial === undefined ? selected : filteredPlan(selected, [...request.initial.keys()]),
            index: request.wave.index,
          },
    ),
    request.provider,
  );
});

const userStart = Effect.fn("StartupCompletion.userStart")(function* (request: UserStart) {
  yield* completeAppBuild(request);
  yield* verifyGlobalConsumerAdmission;
  const routes = applyAppRoutes(request.router, request.plan, request.events, request.landofileRouter).pipe(
    Effect.flatMap(({ authorities }) => verifyPublishedRouteUrls(request.routeUrls, authorities)),
  );
  yield* request.plan.routes.length === 0
    ? routes
    : withRoutesStartProgress({ events: request.events, plan: request.plan, work: routes });
  yield* reconcileRouterAppNetworks(request.router, {
    owner: String(request.plan.id),
    trigger: request.plan,
    events: request.events,
  });
  return yield* waitForServiceReadiness(request);
});
/**
 * Routes to publish after a selected operation: those of the selected services, of services whose
 * route URL another service reads (activation verifies those authorities), and of every other
 * service unless it is verified down. An unanswered observation keeps the route.
 */
const publishedRoutePlan = Effect.fnUntraced(function* (request: Selected) {
  const kept = new Set([
    ...Object.keys(request.selectedPlan.services),
    ...(request.routeUrls?.authorities.keys() ?? []),
  ]);
  const others = [
    ...new Set(
      request.routePlan.routes.map(({ service }) => service).filter((service) => !kept.has(service)),
    ),
  ];
  if (others.length === 0) return request.routePlan;
  const observed = yield* observeServices(Effect.succeed(request.provider), request.plan, others);
  const down = new Set(
    others.filter((service) => {
      const status = observed.get(service)?.status;
      return status !== undefined && isDownRunStatus(status);
    }),
  );
  return down.size === 0
    ? request.routePlan
    : { ...request.routePlan, routes: request.routePlan.routes.filter(({ service }) => !down.has(service)) };
});

const selected = Effect.fn("StartupCompletion.selected")(function* (request: Selected) {
  yield* completeAppBuild(request);
  yield* verifyGlobalConsumerAdmission;
  const routePlan = yield* publishedRoutePlan(request);
  const selectedServices = new Set(Object.keys(request.selectedPlan.services));
  const { servable, omitted } = partitionServableRetainedRoutes(routePlan.routes, selectedServices);
  const publishedPlan = { ...routePlan, routes: servable };
  const routes = applyAppRoutes(request.router, publishedPlan, request.events, request.landofileRouter).pipe(
    Effect.flatMap(({ authorities }) => verifyPublishedRouteUrls(request.routeUrls, authorities)),
  );
  yield* servable.length === 0
    ? routes
    : withRoutesStartProgress({ events: request.events, plan: publishedPlan, work: routes });
  yield* reconcileRouterAppNetworks(request.router, {
    owner: String(request.routePlan.id),
    trigger: request.routePlan,
    events: request.events,
  });
  if (omitted.length > 0) {
    const services = [...selectedServices];
    yield* publishCommandWarnings(
      [
        omittedRetainedRoutesWarning({
          owner: routeOwnerFromPlan(routePlan),
          omitted,
          after: `${request.policy === "selected-start" ? "starting" : "relaunching"} ${services.join(", ")}`,
          services,
        }),
      ],
      { events: request.events },
    );
  }
  return yield* waitForServiceReadiness(request);
});
const scratch = Effect.fn("StartupCompletion.scratch")(function* (request: Scratch) {
  // A fresh scratch never published anything, so a route-free plan neither starts nor touches the router.
  if (request.plan.routes.length > 0 && routerEnabled(request.plan)) {
    const { authorities } = yield* publishAppRoutes(
      request.router,
      request.plan,
      request.landofileRouter,
    ).pipe(
      mapFailures((cause) =>
        cause instanceof AppPlacementError
          ? cause
          : new ScratchAppError({
              operation: "start",
              message: `Unable to publish routes for scratch app ${request.id}: ${cause.message}`,
              cause,
              remediation: `${cause.remediation ?? "Fix the router problem."} Then start the scratch again.`,
            }),
      ),
    );
    yield* verifyPublishedRouteUrls(request.routeUrls, authorities);
  }
  // Route-free scratches still receive other apps' public names.
  yield* reconcileRouterAppNetworks(request.router, {
    owner: String(request.plan.id),
    trigger: request.plan,
  });
  return yield* waitForServiceReadiness(request);
});

export function completeStartup(request: Intermediate): ReturnType<typeof completeAppBuild>;
export function completeStartup(
  request: UserStart | Selected,
): ReturnType<typeof userStart> | ReturnType<typeof selected>;
export function completeStartup(request: EnsureGlobal): ReturnType<typeof waitForServiceReadiness>;
export function completeStartup(request: Scratch): ReturnType<typeof scratch>;
export function completeStartup<E>(request: GlobalGroups<E>): ReturnType<typeof completeGlobalGroups<E>>;
export function completeStartup<E>(
  request: Intermediate | UserStart | Selected | EnsureGlobal | Scratch | GlobalGroups<E>,
) {
  switch (request.policy) {
    case "user-wave":
      return completeAppBuild(request.request);
    case "user-start":
      return userStart(request);
    case "selected":
    case "selected-start":
      return selected(request);
    case "ensure-global":
      return waitForServiceReadiness(request);
    case "scratch":
      return scratch(request);
    case "global-groups":
      return completeGlobalGroups(request);
    default:
      return request satisfies never;
  }
}
