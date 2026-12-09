import type { ProxyError } from "@lando/sdk/errors";
import { type AppPlan, landoRouterNetworkAliases } from "@lando/sdk/schema";
import {
  GlobalAppService,
  RouterService,
  type RouterServiceShape,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { Effect, Option, Result } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";

const usableRouter = (router: RouterServiceShape): boolean => unavailableRouterReason(router) === undefined;

/** Only a plan that publishes routes shares the router's provider, so only it can have the router attached. */
const publishesRoutes = (plan: AppPlan): boolean => routerEnabled(plan) && plan.routes.length > 0;

// In-container public names add to a start that already succeeded, so a failure here only warns.
const warnUnless = Effect.fnUntraced(function* (
  plan: AppPlan,
  change: Effect.Effect<void, ProxyError>,
  events?: ProgressEmitter,
) {
  const result = yield* Effect.result(change);
  if (Result.isSuccess(result)) return;
  yield* publishCommandWarnings(
    [
      {
        code: "LANDO_ROUTER_APP_NETWORK_FAILED",
        message: `The router could not update its attachment to ${plan.name}'s network, so the app's public hostnames may not resolve from its containers. ${result.failure.message}`,
        remediation: result.failure.remediation,
        context: { owner: String(plan.id) },
      },
    ],
    events === undefined ? undefined : { events },
  );
});

const changeAppNetwork = (
  router: RouterServiceShape,
  plan: AppPlan,
  change: "attach" | "detach",
  events?: ProgressEmitter,
) => {
  const effect = change === "attach" ? router.attachAppNetwork?.(plan) : router.detachAppNetwork?.(plan);
  return effect === undefined || !usableRouter(router) ? Effect.void : warnUnless(plan, effect, events);
};

/** Bring the router's attachment to one app's private network in line with that app's routes. */
const syncAppNetwork = (router: RouterServiceShape, plan: AppPlan, events?: ProgressEmitter) =>
  changeAppNetwork(router, plan, landoRouterNetworkAliases(plan).length > 0 ? "attach" : "detach", events);

/**
 * Whether any of the app's services runs. A stopped app keeps its applied plan and its network, but
 * the router left that network at stop and must not rejoin it until the app starts again.
 */
const runsAService = (provider: RuntimeProviderShape, plan: AppPlan) =>
  provider.list({ app: plan.id }).pipe(
    Effect.map((services) => services.some((service) => service.status === "running")),
    Effect.orElseSucceed(() => false),
  );

/**
 * Re-assert the router's attachment to every running routed app on its provider, skipping `except`.
 * Attachments live on the router container, so a recreated router has lost them all.
 */
export const reattachRouterAppNetworks = Effect.fn("Lifecycle.reattachRouterAppNetworks")(function* (
  router: RouterServiceShape,
  options: { readonly except?: AppPlan["id"]; readonly events?: ProgressEmitter } = {},
) {
  if (router.attachAppNetwork === undefined || !usableRouter(router)) return;
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const globalApp = yield* Effect.serviceOption(GlobalAppService);
  if (Option.isNone(registry) || Option.isNone(globalApp)) return;
  const applied = yield* Effect.result(
    globalApp.value.providerId.pipe(
      Effect.flatMap((id) => registry.value.select(id)),
      Effect.flatMap((provider) =>
        (provider.appliedPlans ?? Effect.succeed([])).pipe(Effect.map((plans) => ({ provider, plans }))),
      ),
    ),
  );
  // Without an inventory there is nothing to re-assert; each app re-attaches on its next start.
  if (Result.isFailure(applied)) return;
  const { provider, plans } = applied.success;
  for (const plan of plans) {
    if (plan.id === options.except || !publishesRoutes(plan)) continue;
    if (!(yield* runsAService(provider, plan))) continue;
    yield* syncAppNetwork(router, plan, options.events);
  }
});

/**
 * After an app's routes are published: answer its public names on its private network, then
 * re-assert every other running routed app's attachment, which a recreated router would have lost.
 * A start that drops every route of a `previous` plan that had exact names leaves that network now,
 * so the old names stop reaching a router that no longer routes them.
 */
export const answerAppHostnames = Effect.fn("Lifecycle.answerAppHostnames")(function* (
  router: RouterServiceShape,
  plan: AppPlan,
  events?: ProgressEmitter,
  previous?: AppPlan,
) {
  if (!publishesRoutes(plan)) {
    if (previous !== undefined && publishesRoutes(previous) && landoRouterNetworkAliases(previous).length > 0)
      yield* changeAppNetwork(router, previous, "detach", events);
    return;
  }
  yield* syncAppNetwork(router, plan, events);
  yield* reattachRouterAppNetworks(router, { except: plan.id, ...(events === undefined ? {} : { events }) });
});

/** Teardown leaves the app's private network; the bridge removal backstop covers a router that cannot. */
export const leaveAppNetwork = Effect.fn("Lifecycle.leaveAppNetwork")(function* (plan: AppPlan) {
  if (!publishesRoutes(plan)) return;
  const router = yield* Effect.serviceOption(RouterService);
  if (Option.isSome(router)) yield* changeAppNetwork(router.value, plan, "detach");
});
