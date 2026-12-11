import { ownsAppliedGlobalService } from "@lando/container-runtime/applied-global-service";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { GlobalAppError, ProxyApplyError, ProxySetupError } from "@lando/sdk/errors";
import { type AppPlanBase, type RoutePlan, type ServicePlan, isActiveRunStatus } from "@lando/sdk/schema";
import {
  type ProviderError,
  RouterService,
  type RouterServiceShape,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { Context, Effect } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import { routeOwnerFromPlan } from "../lifecycle/route-owner.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";

export type GlobalRouterStartupPlan = Pick<AppPlanBase, "services" | "router" | "requires">;

export type GlobalRoutePublication =
  | { readonly kind: "withdrawn" }
  | { readonly kind: "no-router" }
  | { readonly kind: "replaced"; readonly routes: ReadonlyArray<RoutePlan> };

/** Fail with the router selection reason before mutation when a routed plan has no selectable router. */
export const requireSelectableRouter = Effect.fn("GlobalRouting.requireSelectableRouter")(function* (
  plan: AppPlanBase,
): Effect.fn.Return<void, ProxySetupError, RouterService> {
  if (!routerEnabled(plan) || plan.routes.length === 0) return;
  const unavailable = unavailableRouterReason(yield* RouterService);
  if (unavailable === undefined) return;
  return yield* Effect.fail(
    new ProxySetupError({
      message: unavailable.message,
      proxyId: unavailable.proxyId,
      remediation: unavailable.remediation,
    }),
  );
});

export const requireSelectableGlobalRouter = (plan: AppPlanBase, services: ReadonlySet<string>) =>
  requireSelectableRouter({ ...plan, routes: plan.routes.filter((route) => services.has(route.service)) });

export const appliedGlobalRouterStartupPlan = (
  plan: Pick<AppPlanBase, "router" | "requires">,
  services: ReadonlyArray<ServicePlan>,
): GlobalRouterStartupPlan => ({
  services: Object.fromEntries(services.map((service) => [service.name, service])),
  ...(plan.router === undefined ? {} : { router: plan.router }),
  ...(plan.requires === undefined ? {} : { requires: plan.requires }),
});

/**
 * Global services that back the active router. A plan that recorded its router carries the
 * router's declared services in `requires`; an older plan only knew the router by its id.
 */
export const routerBackingServices = (
  plan: Pick<AppPlanBase, "router" | "requires">,
  routerId: string,
): ReadonlyArray<string> =>
  plan.router?.id === undefined ? [routerId] : (plan.requires?.globalServices ?? []);

const GlobalRouterStartupPlanObserver = Context.Reference<
  ((plan: GlobalRouterStartupPlan) => Effect.Effect<void>) | undefined
>("@lando/engine/GlobalRouterStartupPlanObserver", { defaultValue: () => undefined });

export const recordGlobalRouterStartupPlan = Effect.fn("GlobalRouting.recordRouterStartupPlan")(function* (
  plan: GlobalRouterStartupPlan,
) {
  const observer = yield* GlobalRouterStartupPlanObserver;
  if (observer !== undefined) yield* observer(plan);
});

export const withGlobalRouterStartupPlanObserver = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  observer: (plan: GlobalRouterStartupPlan) => Effect.Effect<void>,
): Effect.Effect<A, E, R> => body.pipe(Effect.provideService(GlobalRouterStartupPlanObserver, observer));

export const revalidateAppliedGlobalRouterStartup = Effect.fn("GlobalRouting.revalidateAppliedRouter")(
  function* (plan: GlobalRouterStartupPlan | undefined) {
    const router = yield* RouterService;
    const backing = plan === undefined ? [] : routerBackingServices(plan, router.id);
    if (Object.values(plan?.services ?? {}).some((service) => backing.includes(service.name))) {
      yield* router.revalidateStartup;
    }
  },
);

export const withdrawGlobalRoutes = Effect.fn("GlobalRoutes.withdraw")(function* (
  router: RouterServiceShape,
  plan: AppPlanBase,
): Effect.fn.Return<{ readonly kind: "withdrawn" } | { readonly kind: "no-router" }, ProxyApplyError> {
  const reason = unavailableRouterReason(router);
  return yield* router.removeRoutes(routeOwnerFromPlan(plan)).pipe(
    Effect.as({ kind: "withdrawn" } as const),
    Effect.catchIf(
      (error) => error === reason,
      () => Effect.succeed({ kind: "no-router" } as const),
    ),
    mapFailures(
      (error) =>
        new ProxyApplyError({
          proxyId: error.proxyId,
          app: String(plan.id),
          message: `Routes the global app published earlier could not be withdrawn, so its old URLs may still resolve. Its services remain applied. ${error.message}`,
          remediation: `${error.remediation} Inspect the global app with \`lando global:info\`, fix the router problem, then run \`lando global:start\` again.`,
          cause: error,
        }),
    ),
  );
});

export const publishGlobalRoutes = Effect.fn("GlobalRoutes.publish")(function* (
  router: RouterServiceShape,
  provider: Pick<RuntimeProviderShape, "list">,
  plan: AppPlanBase,
  outcome: { readonly started: ReadonlySet<string>; readonly failed: ReadonlySet<string> },
): Effect.fn.Return<GlobalRoutePublication | undefined, ProxyApplyError | ProviderError | GlobalAppError> {
  if (outcome.failed.size > 0) return;
  if (plan.routes.length === 0 || !routerEnabled(plan)) return yield* withdrawGlobalRoutes(router, plan);
  const { started } = outcome;
  const observed = plan.routes.some((route) => !started.has(route.service))
    ? yield* provider.list({ app: plan.id })
    : [];
  const active = new Set(
    observed
      .filter((service) => ownsAppliedGlobalService(plan, service) && isActiveRunStatus(service.status))
      .map((service) => service.service),
  );
  const routes = plan.routes.filter((route) => started.has(route.service) || active.has(route.service));
  if (routes.length === 0) return yield* withdrawGlobalRoutes(router, plan);
  yield* router.applyRoutes(routes, routeOwnerFromPlan(plan));
  return { kind: "replaced", routes } as const;
});

/** Partition global services into connected dependency components so independent services isolate failures. */
export const serviceGroups = (
  services: ReadonlyArray<ServicePlan>,
  bindings: ReadonlyArray<readonly [string, string]> = [],
): ReadonlyArray<ReadonlyArray<ServicePlan>> => {
  const byName = new Map(services.map((service) => [service.name, service]));
  const bound = new Map<string, Set<string>>();
  for (const [left, right] of bindings) {
    if (left === right) continue;
    const leftSet = bound.get(left) ?? new Set<string>();
    leftSet.add(right);
    bound.set(left, leftSet);
    const rightSet = bound.get(right) ?? new Set<string>();
    rightSet.add(left);
    bound.set(right, rightSet);
  }
  const remaining = new Set(services.map((service) => service.name));
  const groups: Array<ReadonlyArray<ServicePlan>> = [];
  for (const service of services) {
    if (!remaining.has(service.name)) continue;
    const members = new Set([service.name]);
    remaining.delete(service.name);
    for (const name of members) {
      for (const candidate of services) {
        if (!remaining.has(candidate.name)) continue;
        if (
          candidate.dependsOn.some((dep) => dep.service === name) ||
          byName.get(name)?.dependsOn.some((dep) => dep.service === candidate.name) ||
          bound.get(String(name))?.has(String(candidate.name))
        ) {
          members.add(candidate.name);
          remaining.delete(candidate.name);
        }
      }
    }
    groups.push(services.filter((candidate) => members.has(candidate.name)));
  }
  return groups;
};

export const globalServiceGroupError = <E>(
  operation: "start" | "rebuild",
  outcome: {
    readonly services: ReadonlyArray<ServicePlan>;
    readonly failures: ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly error: E }>;
  },
): GlobalAppError | E | undefined => {
  const firstFailure = outcome.failures[0];
  if (firstFailure === undefined) return undefined;
  if (outcome.services.length === 0) return firstFailure.error;
  const failed = outcome.failures.flatMap((failure) => failure.names);
  const running = outcome.services.map((service) => service.name);
  return new GlobalAppError({
    operation,
    message: `Global ${failed.length === 1 ? "service" : "services"} ${failed.join(", ")} failed to ${operation}; ${running.join(", ")} ${running.length === 1 ? "is" : "are"} running.`,
    remediation:
      causeRemediation(firstFailure.error) ??
      (operation === "start"
        ? "Fix the error above, then run `lando global:start` to retry the global services. Run `lando doctor` if the failure persists."
        : "Fix the error above, then run `lando global:rebuild`. Run `lando doctor` if the failure persists."),
    cause: firstFailure.error,
  });
};
