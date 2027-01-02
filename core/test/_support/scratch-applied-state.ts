import { type AppId, type AppliedAppPlan, appliedPlanRecord } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import type { TestRuntimeProviderRegistryOverrides } from "@lando/sdk/test";
import { Effect } from "effect";

/** A successful apply publishes a receipt; a partial apply owns resources through inventory instead. */
export const withScratchAppliedState = (base: RuntimeProviderShape) => {
  const receipts = new Map<AppId, AppliedAppPlan>();
  const provider: RuntimeProviderShape = {
    ...base,
    apply: (plan, options) =>
      base
        .apply(plan, options)
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => receipts.set(plan.id, appliedPlanRecord(options.recordedPlan ?? plan))),
          ),
        ),
    bringDown: (target, options) =>
      base.bringDown(target, options).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (
              options.containers === "remove" &&
              options.removeState !== false &&
              outcome.kind === "removed"
            )
              receipts.delete(target.app);
          }),
        ),
      ),
  };
  const registry = {
    appliedStateInventory: (id) =>
      Effect.sync(() => ({
        plans: [...receipts.values()].filter((plan) => plan.provider === id),
        unreadable: [],
      })),
  } satisfies Pick<TestRuntimeProviderRegistryOverrides, "appliedStateInventory">;
  return { provider, registry };
};
