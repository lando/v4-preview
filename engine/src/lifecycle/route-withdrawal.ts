import type { ProxyApplyError, ProxyError } from "@lando/sdk/errors";
import {
  type AppRouteOwner,
  type LandoCommandWarning,
  type RoutePlan,
  certificateNameForHostname,
} from "@lando/sdk/schema";
import { type EventService, RouterService } from "@lando/sdk/services";
import type { TaskTreeController } from "@lando/sdk/task-progress";
import { Effect, Option, Result } from "effect";

import { publishCommandWarnings } from "../services/command-warnings.ts";
import { removeRouterRouteFiles, unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { reconcileRouterAppNetworks } from "./router-networks.ts";

export interface PartitionedRetainedRoutes {
  readonly servable: ReadonlyArray<RoutePlan>;
  readonly omitted: ReadonlyArray<RoutePlan>;
}

/**
 * Split routes for publication into the set the router can serve and the legacy HTTPS legs it
 * cannot. Freshly planned routes of selected services are never silently downgraded; retained
 * routes from an older applied plan omit an uncoverable HTTPS leg, downgrading `both` to `http`.
 */
export const partitionServableRetainedRoutes = (
  routes: ReadonlyArray<RoutePlan>,
  selectedServices?: ReadonlySet<string>,
): PartitionedRetainedRoutes => {
  const servable: RoutePlan[] = [];
  const omitted: RoutePlan[] = [];
  for (const route of routes) {
    if (selectedServices?.has(String(route.service))) {
      servable.push(route);
    } else if (route.scheme === "http" || certificateNameForHostname(route.hostname) !== undefined) {
      servable.push(route);
    } else if (route.scheme === "both") {
      servable.push({ ...route, scheme: "http" });
      omitted.push(route);
    } else {
      omitted.push(route);
    }
  }
  return { servable, omitted };
};

export const omittedRetainedRoutesWarning = (input: {
  readonly owner: AppRouteOwner;
  readonly omitted: ReadonlyArray<RoutePlan>;
  readonly after: string;
  readonly services: ReadonlyArray<string>;
}): Extract<LandoCommandWarning, { code: "LANDO_ROUTES_NOT_REPUBLISHED" }> => {
  const hostnames = [...new Set(input.omitted.map((route) => route.hostname))];
  const downgraded = input.omitted.some((route) => route.scheme === "both");
  return {
    code: "LANDO_ROUTES_NOT_REPUBLISHED",
    message: `Routes for ${input.owner.id} were not fully updated after ${input.after}: ${hostnames.join(", ")} cannot get an HTTPS certificate, so their HTTPS endpoints were omitted${downgraded ? " (both-scheme routes kept only their HTTP endpoint)" : ""}.`,
    remediation:
      "Use scheme: http or a certificate-coverable hostname for these routes, then restart the app.",
    context: { owner: String(input.owner.id), stopped: input.services.join(",") },
  };
};

/** Only `withdrawn` proves persisted route cleanup; neither outcome proves live absence. */
export type RouteWithdrawal =
  | { readonly kind: "withdrawn" }
  | { readonly kind: "skipped"; readonly reason: string };

/** `defer-networks` removes routes normally; the caller reconciles after removing applied state. */
export type RouteWithdrawalMode = "routes-only" | "reconcile-networks" | "defer-networks";

/** Reconcile after a teardown that withdrew normally before removing applied state. */
export const reconcileDestroyedOwnerNetworks = Effect.fnUntraced(function* (owner: AppRouteOwner) {
  const router = yield* Effect.serviceOption(RouterService);
  if (Option.isSome(router)) yield* reconcileRouterAppNetworks(router.value, { owner: String(owner.id) });
});

/**
 * Teardown withdraws routes through the selected router, and a failure there is fatal. With no
 * selectable router, teardown withdraws through every installed router instead; when none is
 * installed or any of them fails, teardown warns with that cause and continues without proof of
 * cleanup.
 */
export const withdrawOwnerRoutes = Effect.fn("Lifecycle.withdrawOwnerRoutes")(function* (
  owner: AppRouteOwner,
  mode: RouteWithdrawalMode = "reconcile-networks",
): Effect.fn.Return<RouteWithdrawal, ProxyError, EventService> {
  const router = yield* Effect.serviceOption(RouterService);
  const unavailable = Option.isSome(router) ? unavailableRouterReason(router.value) : undefined;
  let failure: ProxyError | undefined;
  if (Option.isSome(router)) {
    const remove =
      mode === "routes-only" ? removeRouterRouteFiles(router.value, owner) : router.value.removeRoutes(owner);
    if (unavailable === undefined) {
      yield* remove;
      // A destroyed app's applied plan is gone by now, so the router leaves its network and drops its
      // names; a stopped app keeps both, and this changes nothing.
      if (mode === "reconcile-networks")
        yield* reconcileRouterAppNetworks(router.value, { owner: String(owner.id) });
      return { kind: "withdrawn" };
    }
    const delegated = yield* Effect.result(remove);
    if (Result.isSuccess(delegated)) return { kind: "withdrawn" };
    failure = delegated.failure;
  }
  // The unavailable router fails with its own reason when no router is installed; any other
  // failure came from an installed router and is the cause the user has to act on.
  const installedFailed = failure !== undefined && failure !== unavailable;
  const reason =
    failure === undefined
      ? "No router service is available in this runtime."
      : `${failure.message} ${failure.remediation}`;
  yield* publishCommandWarnings([
    {
      code: "LANDO_ROUTES_NOT_WITHDRAWN",
      message: `Routes for ${owner.id} were not withdrawn because ${
        installedFailed ? "an installed router could not remove them" : "no router is available"
      }. ${failure === undefined ? "No router service is available in this runtime." : failure.message}`,
      ...(failure === undefined ? {} : { remediation: failure.remediation }),
      context: { owner: String(owner.id), cause: installedFailed ? "router-failed" : "no-router" },
    },
  ]);
  return { kind: "skipped", reason };
});

export const settleRoutesTask = (
  tree: TaskTreeController,
  withdrawal: RouteWithdrawal,
): Effect.Effect<void> => {
  switch (withdrawal.kind) {
    case "withdrawn":
      return tree.completeTask("routes");
    case "skipped":
      return tree.warnTask("routes", "Routes not withdrawn");
    default:
      return withdrawal satisfies never;
  }
};

/**
 * Selected teardown republishes the owner's surviving routes. With no selectable router there is
 * nothing to republish through, so stopping warns and continues; an installed router's failure stays fatal.
 */
export const republishRetainedRoutes = Effect.fn("Lifecycle.republishRetainedRoutes")(function* (
  routes: ReadonlyArray<RoutePlan>,
  owner: AppRouteOwner,
  stopped: ReadonlyArray<string>,
): Effect.fn.Return<void, ProxyApplyError, EventService> {
  const maybeRouter = yield* Effect.serviceOption(RouterService);
  const unavailable = Option.isNone(maybeRouter) ? undefined : unavailableRouterReason(maybeRouter.value);
  if (Option.isSome(maybeRouter) && unavailable === undefined) {
    const { servable, omitted } = partitionServableRetainedRoutes(routes);
    yield* maybeRouter.value.applyRoutes(servable, owner);
    if (servable.length === 0) {
      yield* reconcileRouterAppNetworks(maybeRouter.value, { owner: String(owner.id) });
    }
    if (omitted.length > 0) {
      yield* publishCommandWarnings([
        omittedRetainedRoutesWarning({
          owner,
          omitted,
          after: `stopping ${stopped.join(", ")}`,
          services: stopped,
        }),
      ]);
    }
    return;
  }
  yield* publishCommandWarnings([
    {
      code: "LANDO_ROUTES_NOT_REPUBLISHED",
      message: `Routes for ${owner.id} were not updated after stopping ${stopped.join(", ")} because no router is available. ${
        unavailable === undefined ? "No router service is available in this runtime." : unavailable.message
      }`,
      ...(unavailable === undefined ? {} : { remediation: unavailable.remediation }),
      context: { owner: String(owner.id), stopped: stopped.join(",") },
    },
  ]);
});
