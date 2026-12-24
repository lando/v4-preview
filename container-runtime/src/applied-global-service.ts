import { sameRealpath } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  AppId,
  type AppPlanBase,
  type ServiceName,
  planAppIdentity,
  planAppKind,
} from "@lando/sdk/schema";
import type { RuntimeProviderRegistry, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect } from "effect";
import { ownsServiceContainer } from "./native-ownership.ts";

export const ownsAppliedGlobalService = (plan: AppPlanBase, row: ServiceRuntimeInfo): boolean =>
  row.app === plan.id &&
  row.appRoot === planAppIdentity(plan).appRoot &&
  row.providerId === plan.provider &&
  Object.hasOwn(plan.services, row.service) &&
  ownsServiceContainer(plan, row);

export const resolveAppliedGlobalPlan = Effect.fn("GlobalApp.resolveExactAppliedPlan")(function* (
  registry: RuntimeProviderRegistry["Service"],
  roots: { readonly appRoot: AbsolutePath; readonly dataRoot: string },
) {
  const id = AppId.make("global");
  const plan = yield* registry.resolveAppliedPlan(roots.appRoot, { kind: "global", id }, "exact");
  if (
    plan?.id !== id ||
    !sameRealpath(plan.root, roots.appRoot) ||
    (plan.identity?.dataRoot !== undefined && !sameRealpath(plan.identity.dataRoot, roots.dataRoot))
  )
    return undefined;
  return plan;
});

/** Observe a service of the plan matched by resolveAppliedGlobalPlan. */
export const observeAppliedGlobalService = Effect.fn("GlobalApp.observeAppliedService")(function* (
  registry: RuntimeProviderRegistry["Service"],
  plan: AppPlanBase | undefined,
  service: ServiceName,
) {
  if (plan === undefined || !Object.hasOwn(plan.services, service)) return undefined;
  const provider = yield* registry.select(plan);
  if (provider.id !== plan.provider || !(yield* provider.isAvailable)) {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: plan.provider,
        operation: "list",
        message: "The provider for the applied global service is unavailable.",
        remediation: "Restore access to the applied global service's provider and retry.",
      }),
    );
  }
  if ((yield* provider.getStatus).state === "idle") return undefined;
  const observed = (yield* provider.list({ app: plan.id, kind: planAppKind(plan) })).find(
    (row) => row.service === service && ownsAppliedGlobalService(plan, row),
  );
  return observed === undefined ? undefined : { plan, provider, observed };
});
