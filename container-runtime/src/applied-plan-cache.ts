import { mapFailures } from "@lando/sdk/command-result";
import { AppliedStateVersionError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AppCoordinate,
  type AppPlanBase,
  type AppliedAppPlan,
  type AppliedPlanKey,
  type EngineIdentity,
  type ProviderId,
  appliedPlanKey,
  isScratchApp,
} from "@lando/sdk/schema";
import type { AppSelector } from "@lando/sdk/services";
import { Effect } from "effect";

import { mergeAppliedPlan } from "./plan.ts";

export interface AppliedPlanCacheOptions {
  readonly providerId: ProviderId;
  readonly providerName: string;
  readonly engineIdentity?: EngineIdentity;
  readonly appliedPlanState?: PluginStateStore;
  readonly sanitizeAppliedPlan?: (plan: AppPlanBase) => AppPlanBase;
  readonly load: (
    state: PluginStateStore,
    app: AppCoordinate,
  ) => Effect.Effect<AppliedAppPlan | undefined, AppliedPlanCacheError>;
  readonly persist: (
    state: PluginStateStore,
    plan: AppliedAppPlan,
  ) => Effect.Effect<unknown, AppliedPlanCacheError>;
  readonly remove: (
    state: PluginStateStore,
    app: AppCoordinate,
  ) => Effect.Effect<void, AppliedPlanCacheError>;
}

export type AppliedPlanCacheError = ProviderUnavailableError | AppliedStateVersionError;

/** The app a provider call selects. A supplied plan proves its kind; without one the caller states it. */
export const selectedApp = (target: AppSelector): AppCoordinate => ({
  id: target.app,
  kind: isScratchApp(target.plan ?? target) ? "scratch" : "user",
});

const LOCK_REMEDIATION = "Retry after the concurrent app operation completes.";

export const makeAppliedPlanCache = (options: AppliedPlanCacheOptions) => {
  const plans = new Map<AppliedPlanKey, AppliedAppPlan>();
  const state = options.appliedPlanState;
  const sanitize = (plan: AppliedAppPlan): AppliedAppPlan =>
    options.sanitizeAppliedPlan === undefined ? plan : options.sanitizeAppliedPlan(plan);

  const resolveMutationPlan = (
    app: AppCoordinate,
  ): Effect.Effect<AppliedAppPlan | undefined, AppliedPlanCacheError> => {
    const key = appliedPlanKey(app);
    if (state === undefined) return Effect.sync(() => plans.get(key));
    return options.load(state, app).pipe(
      Effect.map((loaded) => (loaded === undefined ? undefined : sanitize(loaded))),
      Effect.tap((loaded) =>
        Effect.sync(() => {
          if (loaded !== undefined) plans.set(key, loaded);
          else plans.delete(key);
        }),
      ),
      Effect.tapError(() => Effect.sync(() => plans.delete(key))),
    );
  };
  const rememberPlan = (
    plan: AppPlanBase,
    mode: { readonly complete?: boolean } = {},
  ): Effect.Effect<void, AppliedPlanCacheError> => {
    const write = Effect.gen(function* () {
      const previous = yield* resolveMutationPlan(plan);
      const { engineIdentity: _incoming, ...merged } = sanitize(mergeAppliedPlan(previous, plan, mode));
      const engineIdentity = options.engineIdentity ?? previous?.engineIdentity;
      const persisted = engineIdentity === undefined ? merged : { ...merged, engineIdentity };
      if (state !== undefined) yield* options.persist(state, persisted);
      plans.set(appliedPlanKey(plan), persisted);
    });
    if (state === undefined) return write;
    return state.withLock(`applied-plan-${appliedPlanKey(plan)}`, write).pipe(
      mapFailures((cause) =>
        cause instanceof ProviderUnavailableError || cause instanceof AppliedStateVersionError
          ? cause
          : new ProviderUnavailableError({
              providerId: options.providerId,
              operation: "applied-state.lock",
              message: `Unable to lock ${options.providerName} applied plan state.`,
              remediation: LOCK_REMEDIATION,
              cause,
            }),
      ),
    );
  };

  // The cached plan is dropped only once state removal succeeds, so a failed
  // removal leaves the cache consistent with what is still on disk.
  const forgetPlan = (app: AppCoordinate): Effect.Effect<void, AppliedPlanCacheError> =>
    (state === undefined ? Effect.void : options.remove(state, app)).pipe(
      Effect.tap(() => Effect.sync(() => plans.delete(appliedPlanKey(app)))),
    );

  return { plans, resolvePlan: resolveMutationPlan, resolveMutationPlan, rememberPlan, forgetPlan };
};
