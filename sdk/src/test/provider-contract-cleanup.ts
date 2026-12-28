import { Effect, Exit } from "effect";
import { type AppPlan, planDataId } from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import { type ContractFailure, requireContract } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";

/**
 * A bring-down that names no plan does nothing once the applied plan is gone, so this passes the
 * plan and then asks the provider what is left.
 */
const removeContractFixture = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlan,
): Effect.fn.Return<void, ContractFailure> {
  yield* provider
    .bringDown({ app: plan.id, plan }, { containers: "remove", volumes: true })
    .pipe(providerContractStep("bringDown removes the contract fixture and its volumes"));
  const containers = yield* provider
    .list({ app: plan.id, includeUnplanned: true })
    .pipe(providerContractStep("list resolves after contract cleanup"));
  const volumes = provider.capabilities.persistentStorage
    ? yield* provider
        .listVolumes({ app: planDataId(plan) }, { requireComplete: true })
        .pipe(providerContractStep("listVolumes resolves after contract cleanup"))
    : [];
  yield* requireContract(
    containers.length === 0 && volumes.length === 0,
    "contract cleanup leaves no container or volume behind",
    { containers, volumes },
  );
});

/** Cleanup failure fails a passing check. After a failed check it is only logged, so the check is what gets reported. */
export const removingContractFixture =
  (provider: RuntimeProviderShape, plan: AppPlan) => (check: Effect.Effect<void, ContractFailure>) =>
    Effect.onExit(check, (exit) => {
      const cleanup = removeContractFixture(provider, plan);
      return Exit.isSuccess(exit)
        ? cleanup
        : cleanup.pipe(Effect.catchCause((cause) => Effect.logWarning("Contract cleanup failed", cause)));
    });
