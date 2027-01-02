import { expect } from "bun:test";
import { ProxyError } from "@lando/sdk/errors";
import { type AppPlan, type AppRouteOwner, LANDO_DATA_ROOT_LABEL, type ServiceName } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeTestRouterService } from "@lando/sdk/test";
import { Effect } from "effect";

export const observedRouteRetryOrphan = (input: {
  readonly plan: AppPlan;
  readonly service: ServiceName;
  readonly dataRoot: string;
}): ServiceRuntimeInfo => ({
  app: input.plan.id,
  service: input.service,
  appRoot: input.plan.root,
  nativeName: `lando-${input.plan.id}--${input.service}`,
  containerId: "fixture-orphan",
  status: "running",
  providerId: input.plan.provider,
  publications: { status: "unknown" },
  labels: {
    "dev.lando.app": input.plan.id,
    "dev.lando.app-root": input.plan.root,
    "dev.lando.service": input.service,
    "dev.lando.provider": input.plan.provider,
    [LANDO_DATA_ROOT_LABEL]: input.dataRoot,
  },
});

export const routeRetryRouter = (input: {
  readonly ownerKey: AppRouteOwner["ownerKey"];
  readonly mixed: boolean;
  readonly checkReconciliation: () => void;
}) => {
  const failure = new ProxyError({
    proxyId: "test",
    message: "fixture route withdrawal failed",
    remediation: "Repair the test router and retry.",
  });
  let published = true;
  let available = false;
  let attempts = 0;
  let reconciliations = 0;
  const remove = (owner: AppRouteOwner) =>
    Effect.suspend(() => {
      expect(owner.ownerKey).toBe(input.ownerKey);
      attempts += 1;
      if (!available) return Effect.fail(failure);
      published = false;
      return Effect.void;
    });
  return {
    failure,
    repair: () => {
      available = true;
    },
    snapshot: () => ({ published, attempts, reconciliations }),
    service: {
      ...makeTestRouterService(),
      removeRoutes: input.mixed
        ? remove
        : () => Effect.die("record-only teardown requires host-only withdrawal"),
      removeRouteFiles: input.mixed ? () => Effect.die("mixed ownership requires normal withdrawal") : remove,
      reconcileAppNetworks: Effect.sync(() => {
        input.checkReconciliation();
        reconciliations += 1;
        return undefined;
      }),
    },
  };
};
