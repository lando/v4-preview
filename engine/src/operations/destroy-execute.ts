import { hasExactVolumeTeardown } from "@lando/container-runtime/provider-assembly";
import { RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { cachePolicyForTeardown, withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { planUsesEphemeralSteps } from "../planner/resource-capabilities.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { executeLockedTeardown } from "./destroy-execute-locked.ts";
import type { TeardownPlan } from "./destroy-plan.ts";

export const executeTeardown = Effect.fn("AppOperation.executeTeardown")(function* (plan: TeardownPlan) {
  const target = plan.target;
  const work = Effect.gen(function* () {
    const registry = yield* RuntimeProviderRegistry;
    if (target === undefined) return yield* executeLockedTeardown(plan);
    const provider = yield* registry.select(target.plan);
    if (hasExactVolumeTeardown(provider) && (plan.options.volumes || plan.options.purgeCaches))
      return yield* executeLockedTeardown(plan);
    const stateStore = yield* StateStore;
    const authored = plan.authored?.plan;
    return yield* withPlanVolumeCoordination({
      plan: target.plan,
      // Ephemeral steps' one-offs mount the authored plan's volumes, locked here in order.
      additionalPlans: [
        ...(plan.applied === undefined ? [] : [plan.applied.plan]),
        ...(authored !== undefined && planUsesEphemeralSteps(authored.events) ? [authored] : []),
      ],
      provider,
      stateStore,
      cachePolicy: cachePolicyForTeardown(plan.options),
      body: () => executeLockedTeardown(plan),
    });
  });
  const refs =
    plan.refs.length === 0 ? [{ kind: "user" as const, id: plan.name, root: plan.root }] : plan.refs;
  return yield* [...refs]
    .sort((a, b) => `${a.root}\0${a.id}`.localeCompare(`${b.root}\0${b.id}`))
    .reduceRight((body, ref) => withAppMutationLock(ref, body), work);
});
