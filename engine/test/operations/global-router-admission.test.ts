import { expect, test } from "bun:test";
import { ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { makeServicePlanFixture, makeTestRouterService } from "@lando/sdk/test";
import { Effect, Layer, Ref } from "effect";

import {
  type GlobalRouterStartupPlan,
  appliedGlobalRouterStartupPlan,
  recordGlobalRouterStartupPlan,
  revalidateAppliedGlobalRouterStartup,
  withGlobalRouterStartupPlanObserver,
} from "../../src/global-app/router-admission.ts";

const routerServicePlan = (name: string): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "lando",
    provider: ProviderId.make("lando"),
    artifact: { kind: "ref", ref: "router-admission:test" },
  });

const routerPlan = (name: string): GlobalRouterStartupPlan => ({
  services: {
    [ServiceName.make(name)]: routerServicePlan(name),
  },
});

for (const name of [undefined, "mailpit"] as const) {
  test(`router outside the applied selection (${name ?? "no plan"}) skips startup revalidation`, async () => {
    const router = {
      ...makeTestRouterService(),
      id: "traefik",
      revalidateStartup: Effect.die("unapplied router must not be probed"),
    };
    const exit = await Effect.runPromiseExit(
      revalidateAppliedGlobalRouterStartup(name === undefined ? undefined : routerPlan(name)).pipe(
        Effect.provide(Layer.succeed(RouterService, router)),
      ),
    );
    expect(exit._tag).toBe("Success");
  });
}

test("the applied router is observed once even if later readiness fails", async () => {
  const calls: string[] = [];
  const router = {
    ...makeTestRouterService(),
    id: "traefik",
    revalidateStartup: Effect.sync(() => {
      calls.push("revalidate");
    }),
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const captured = yield* Ref.make<GlobalRouterStartupPlan | undefined>(undefined);
      yield* withGlobalRouterStartupPlanObserver(
        recordGlobalRouterStartupPlan(routerPlan("traefik")),
        (plan) => Ref.set(captured, plan),
      );
      yield* revalidateAppliedGlobalRouterStartup(yield* Ref.get(captured));
    }).pipe(Effect.provide(Layer.succeed(RouterService, router))),
  );
  expect(calls).toEqual(["revalidate"]);
});

test("appliedGlobalRouterStartupPlan keeps router and requires for renamed backing services", async () => {
  const calls: string[] = [];
  const router = {
    ...makeTestRouterService(),
    id: "custom",
    status: Effect.sync(() => {
      calls.push("status");
      return { state: "stopped" as const, authorities: [], configuredApps: [] };
    }),
    revalidateStartup: Effect.sync(() => {
      calls.push("revalidate");
    }),
  };
  const gateway = routerServicePlan("gateway");
  const renamed = appliedGlobalRouterStartupPlan(
    { router: { enabled: true, id: "custom" }, requires: { globalServices: ["gateway"] } },
    [gateway],
  );
  const serviceless = appliedGlobalRouterStartupPlan(
    { router: { enabled: true, id: "custom" }, requires: { globalServices: [] } },
    [routerServicePlan("custom")],
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* revalidateAppliedGlobalRouterStartup(renamed);
      yield* revalidateAppliedGlobalRouterStartup(serviceless);
    }).pipe(Effect.provide(Layer.succeed(RouterService, router))),
  );
  expect(calls).toEqual(["revalidate"]);
});
