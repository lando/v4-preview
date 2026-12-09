import type { AppPlan, ServicePlan } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { Context, Effect } from "effect";

import { reattachRouterAppNetworks } from "../lifecycle/router-networks.ts";

export type GlobalRouterStartupPlan = Pick<AppPlan, "services" | "router" | "requires">;

export const appliedGlobalRouterStartupPlan = (
  plan: Pick<AppPlan, "router" | "requires">,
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
  plan: Pick<AppPlan, "router" | "requires">,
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
  if (Object.values(plan?.services ?? {}).some((service) => backing.includes(service.name))) {
    yield* router.revalidateStartup;
    // A started or rebuilt router container may be a new one that joined no app network yet.
    yield* reattachRouterAppNetworks(router);
  }
});
