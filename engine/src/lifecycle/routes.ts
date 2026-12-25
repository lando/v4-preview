import type {
  AppPlacementError,
  ProxyApplyError,
  ProxySetupError,
  RouterPortPinMismatch,
  RouterPortsExhausted,
  RouterWatcherError,
} from "@lando/sdk/errors";
import type { AppPlanBase, ProxyApplyResult, RouterConfig } from "@lando/sdk/schema";
import type { RouterServiceShape } from "@lando/sdk/services";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { Effect, Result } from "effect";

import { resolveProxyDefaultDomain } from "../config/proxy-default-domain.ts";
import { resolveRouterConfigForApp, routerEnabled } from "../config/router-config.ts";
import { verifyGlobalConsumerAdmission } from "../operations/global-consumer-lease.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { routeOwnerFromPlan } from "./route-owner.ts";

export const applyAppRoutes = Effect.fn("Lifecycle.applyAppRoutes")(function* (
  proxy: RouterServiceShape,
  plan: AppPlanBase,
  events: ProgressEmitter,
  landofileRouter?: RouterConfig,
): Effect.fn.Return<
  ProxyApplyResult,
  | AppPlacementError
  | ProxySetupError
  | RouterPortsExhausted
  | RouterPortPinMismatch
  | RouterWatcherError
  | ProxyApplyError
  | Effect.Error<typeof verifyGlobalConsumerAdmission>
> {
  if (!routerEnabled(plan) || plan.routes.length === 0) {
    // Best-effort: a disabled or route-free plan must withdraw previously published hostnames.
    const owner = routeOwnerFromPlan(plan);
    const withdrawn = yield* Effect.result(proxy.removeRoutes(owner));
    // A host with no router published nothing, so only a router that tried and failed is worth a warning.
    if (Result.isFailure(withdrawn) && withdrawn.failure !== unavailableRouterReason(proxy)) {
      yield* publishCommandWarnings(
        [
          {
            code: "LANDO_ROUTES_NOT_WITHDRAWN",
            message: `Routes that ${plan.name} published earlier were not withdrawn, so its old URLs may still resolve. ${withdrawn.failure.message}`,
            remediation: withdrawn.failure.remediation,
            context: { owner: String(owner.id), cause: "router-failed" },
          },
        ],
        { events },
      );
    }
    return { app: plan.id, appliedRoutes: [], authorities: [] };
  }
  return yield* publishAppRoutes(proxy, plan, landofileRouter);
});

/** Router setup may start the router and choose its ports, so every nonempty publication runs it first. */
export const setupRouter = Effect.fn("Lifecycle.setupRouter")(function* (
  proxy: RouterServiceShape,
  landofileRouter?: RouterConfig,
) {
  const defaultDomain = yield* resolveProxyDefaultDomain;
  const config = yield* resolveRouterConfigForApp(landofileRouter);
  yield* Effect.scoped(proxy.setup({ defaultDomain, ...config }));
});

export const publishAppRoutes = Effect.fn("Lifecycle.publishAppRoutes")(function* (
  proxy: RouterServiceShape,
  plan: AppPlanBase,
  landofileRouter?: RouterConfig,
) {
  return yield* setupRouter(proxy, landofileRouter).pipe(
    Effect.andThen(verifyGlobalConsumerAdmission),
    Effect.andThen(proxy.applyRoutes(plan.routes, routeOwnerFromPlan(plan))),
  );
});
