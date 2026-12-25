import type { StateStoreError } from "@lando/sdk/errors";
import { type AppPlanBase, type ServiceName, landoRouterNetworkAliases } from "@lando/sdk/schema";
import {
  type AppNetworkReconcile,
  type ProviderError,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { Effect } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import { GLOBAL_APP_ID } from "./service.ts";

export const ROUTER_APP_NETWORKS_LOCK_KEY = "router-app-networks";

/**
 * Reconcile a global service's membership of app networks against the applied apps on its provider.
 * Acquires its own leaf advisory lock around reading applied apps and converging memberships;
 * nothing else may be acquired inside this lock, and warnings belong outside it.
 */
export const reconcileGlobalServiceAppNetworks = Effect.fn("GlobalApp.reconcileServiceAppNetworks")(
  function* (
    provider: Pick<RuntimeProviderShape, "id" | "capabilities" | "appliedPlans" | "reconcileAppNetworks">,
    plan: AppPlanBase,
    service: ServiceName,
  ): Effect.fn.Return<AppNetworkReconcile | undefined, ProviderError | StateStoreError, StateStore> {
    const reconcile = provider.reconcileAppNetworks;
    if (provider.capabilities.appNetworkAttach !== true || reconcile === undefined) return undefined;
    const stateStore = yield* StateStore;
    return yield* stateStore.withLock(
      ROUTER_APP_NETWORKS_LOCK_KEY,
      Effect.gen(function* () {
        const applied = (yield* provider.appliedPlans ?? Effect.succeed([])).filter(
          (app) => app.id !== GLOBAL_APP_ID && app.provider === provider.id,
        );
        const aliases = landoRouterNetworkAliases(applied.filter((app) => routerEnabled(app)));
        // With no name to answer, the router has no reason to be on any app network.
        return yield* reconcile(
          { app: plan.id, service, plan },
          aliases.length === 0 ? [] : applied,
          aliases,
        );
      }),
      { wait: "operation", resource: "router app-network membership" },
    );
  },
);
