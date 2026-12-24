import { ownsAppliedGlobalService } from "@lando/container-runtime/applied-global-service";
import { mapFailures } from "@lando/sdk/command-result";
import { type GlobalAppError, ProxyApplyError } from "@lando/sdk/errors";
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
import { setupRouter } from "../lifecycle/routes.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { withGlobalRoutePublication } from "./activation-scope.ts";

export type GlobalRouterStartupPlan = Pick<AppPlanBase, "services" | "router" | "requires">;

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

/** Record applied services before readiness or route publication can fail. */
export const recordGlobalRouterStartupPlan = Effect.fn("GlobalApp.recordRouterStartupPlan")(function* (
  plan: GlobalRouterStartupPlan,
) {
  const observer = yield* GlobalRouterStartupPlanObserver;
  if (observer !== undefined) yield* observer(plan);
});

export const withGlobalRouterStartupPlanObserver = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  observer: (plan: GlobalRouterStartupPlan) => Effect.Effect<void>,
): Effect.Effect<A, E, R> => body.pipe(Effect.provideService(GlobalRouterStartupPlanObserver, observer));

/** Revalidate only the router actually admitted and applied by this operation. */
export const revalidateAppliedGlobalRouterStartup = Effect.fn("GlobalApp.revalidateAppliedRouter")(function* (
  plan: GlobalRouterStartupPlan | undefined,
) {
  const router = yield* RouterService;
  const backing = plan === undefined ? [] : routerBackingServices(plan, router.id);
  if (Object.values(plan?.services ?? {}).some((service) => backing.includes(service.name)))
    yield* router.revalidateStartup;
});

type GlobalRouteWithdrawal = { readonly kind: "withdrawn" } | { readonly kind: "no-router" };
export type GlobalRoutePublication =
  | GlobalRouteWithdrawal
  | { readonly kind: "replaced"; readonly routes: ReadonlyArray<RoutePlan> };

/** Restart settles its receipt before publication releases the claim to policy changes. */
export const GlobalRoutePublicationRecorder = Context.Reference<
  ((outcome: GlobalRoutePublication) => Effect.Effect<void, GlobalAppError>) | undefined
>("@lando/engine/GlobalRoutePublicationRecorder", { defaultValue: () => undefined });

/**
 * Withdraw the global app's route definition without router setup. Only the unavailable router's own
 * reason (no router installed, so nothing was published) is silent; an installed router's failure
 * fails the command while the applied services stay up.
 */
export const withdrawGlobalRoutes = Effect.fn("GlobalRoutes.withdraw")(function* (
  router: RouterServiceShape,
  plan: AppPlanBase,
): Effect.fn.Return<GlobalRouteWithdrawal, ProxyApplyError> {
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

/**
 * Replace the global route file only after all selected groups succeed, retaining active owned siblings.
 */
export const publishGlobalRoutes = Effect.fn("GlobalRoutes.publish")(function* (
  router: RouterServiceShape,
  provider: Pick<RuntimeProviderShape, "list">,
  plan: AppPlanBase,
  outcome: {
    readonly started: ReadonlySet<string>;
    readonly failed: ReadonlySet<string>;
  },
  beforeRoutes?: Effect.Effect<void, GlobalAppError>,
): Effect.fn.Return<
  GlobalRoutePublication | undefined,
  ProxyApplyError | ProviderError | GlobalAppError | Effect.Error<ReturnType<typeof setupRouter>>
> {
  if (outcome.failed.size > 0) return;
  const withdraw = withdrawGlobalRoutes(router, plan);
  return yield* withGlobalRoutePublication(
    Effect.gen(function* () {
      if (plan.routes.length === 0 || !routerEnabled(plan)) {
        yield* beforeRoutes ?? Effect.void;
        // A route-free or router-disabled plan must not leave previously published hostnames live.
        return yield* withdraw;
      }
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
      if (routes.length === 0) {
        yield* beforeRoutes ?? Effect.void;
        // An empty selection removes the definition; it never publishes an empty route set.
        return yield* withdraw;
      }
      yield* setupRouter(router);
      // Setup can wait for the router, so recheck the policy after it, right before publishing.
      yield* beforeRoutes ?? Effect.void;
      yield* router.applyRoutes(routes, routeOwnerFromPlan(plan));
      return { kind: "replaced", routes } as const;
    }).pipe(
      Effect.tap((outcome) =>
        Effect.flatMap(GlobalRoutePublicationRecorder, (record) => record?.(outcome) ?? Effect.void),
      ),
    ),
  );
});
