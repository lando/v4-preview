import { ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import { withAuthoredNetworksOf } from "@lando/container-runtime/plan";
import { type AppPlanBase, planAppKind } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeRouteAccumulator } from "../planner/route-identity.ts";
import { composeGlobalRecordedPlan } from "./global-recorded-plan.ts";
import { selectGlobalPlan } from "./global-selected-plan.ts";
import { sharedResourceBindings } from "./global-sibling-conflicts.ts";
import { ownedContainers } from "./owned-containers.ts";

/**
 * Removes the containers and networks of an applied global plan and keeps its named volumes. A failed
 * attempt can leave a container the plan does not name, and one still attached to the plan's networks
 * would block their removal, so those go first. It can also leave a network only `desired` names.
 * Succeeds with whether any of them was running.
 */
export const tearDownGlobalRealization = Effect.fn("GlobalApp.tearDownRealization")(function* (
  provider: Pick<RuntimeProviderShape, "list" | "bringDown" | "bringDownObserved">,
  plan: AppPlanBase,
  desired: AppPlanBase,
  options: { readonly removeState: boolean },
) {
  const observed = ownedContainers(
    plan,
    yield* provider.list({ app: plan.id, kind: planAppKind(plan), includeUnplanned: true }),
  );
  for (const row of observed) {
    if (Object.hasOwn(plan.services, row.service) || !ownsServiceContainer(plan, row)) continue;
    yield* provider.bringDownObserved(row, "remove");
  }
  yield* provider.bringDown(
    { app: plan.id, plan: withAuthoredNetworksOf(plan, desired) },
    { containers: "remove", volumes: false, ...options },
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
