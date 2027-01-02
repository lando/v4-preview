import { ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import { withAuthoredNetworksOf } from "@lando/container-runtime/plan";
import { type AppPlanBase, isActiveRunStatus } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeRouteAccumulator } from "../planner/route-identity.ts";
import { composeGlobalRecordedPlan } from "./global-recorded-plan.ts";
import { selectGlobalPlan } from "./global-selected-plan.ts";
import { sharedResourceBindings } from "./global-sibling-conflicts.ts";
import { ownedContainers } from "./owned-containers.ts";

/**
 * Removes the global realization and keeps its named volumes. Label-proven leftovers go first
 * so they do not block network removal. With no teardown plan, only label-proven containers
 * can be removed by native identity.
 */
export const tearDownGlobalRealization = Effect.fn("GlobalApp.tearDownRealization")(function* (
  provider: Pick<RuntimeProviderShape, "list" | "bringDown" | "bringDownObserved" | "readEngineIdentity">,
  desired: AppPlanBase,
  { prior, removeState }: { readonly prior: AppPlanBase | undefined; readonly removeState: boolean },
) {
  let plan: AppPlanBase | undefined = prior ?? desired;
  if (prior === undefined && provider.readEngineIdentity !== undefined) {
    // Inventory can outlive the applied record. The provider still verifies its storage claim.
    const registry = yield* RuntimeProviderRegistry;
    const ownership = yield* registry.resourceOwnership?.(desired.provider, desired.root) ??
      Effect.succeed(undefined);
    if (!ownership?.appIds.includes(desired.id)) plan = undefined;
  }
  const owner = plan ?? desired;
  const observed = ownedContainers(owner, yield* provider.list({ app: owner.id, includeUnplanned: true }));
  let stoppedServices = false;
  for (const row of observed) {
    if (plan !== undefined && Object.hasOwn(plan.services, row.service)) continue;
    if (!ownsServiceContainer(owner, row)) continue;
    const receipt = yield* provider.bringDownObserved(row, "remove");
    if (receipt.action === "removed" && isActiveRunStatus(row.status)) stoppedServices = true;
  }
  if (plan === undefined) return stoppedServices;
  yield* provider.bringDown(
    { app: plan.id, plan: withAuthoredNetworksOf(plan, desired) },
    { containers: "remove", volumes: false, removeState },
  );
  return observed.some(({ status }) => status === "running");
});

/**
 * The record each rebuilt group advances: previous metadata of the services about to be rebuilt,
 * without the ones the desired plan dropped. Services that move a shared resource between them
 * cannot be recorded half old and half new, so `bindings` makes those advance as one group.
 */
export const prepareGlobalRebuildRecord = Effect.fn("GlobalApp.prepareRebuildRecord")(function* (
  desired: AppPlanBase,
  recorded: AppPlanBase | undefined,
) {
  const empty: AppPlanBase = { ...selectGlobalPlan(recorded ?? desired, new Set()), routes: [] };
  const prior = recorded ?? empty;
  const retained = Object.keys(prior.services).filter((id) => Object.hasOwn(desired.services, id));
  // A whole-app start that failed partway can record a moved hostname for its new and its old service.
  // It lists the new route first, so the old service gives up its routes.
  const routed = new Set(retained);
  const accumulator = makeRouteAccumulator();
  for (const route of prior.routes) {
    if (!routed.has(route.service)) continue;
    const added = yield* Effect.result(accumulator.add(route, { path: ["services", route.service] }));
    if (added._tag === "Failure") routed.delete(route.service);
  }
  return {
    recordedPlan: yield* composeGlobalRecordedPlan(empty, prior, new Set(retained), routed, new Set()),
    bindings: yield* sharedResourceBindings(
      desired,
      prior,
      retained.map((id) => ({ id, routes: true })),
    ),
  };
});
