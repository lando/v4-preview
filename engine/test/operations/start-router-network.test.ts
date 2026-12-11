import { expect, test } from "bun:test";
import type { AppPlan } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { TestRouterService, makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";

import { startApp } from "../../src/operations/start.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

test("a whole start brings the router's app-network membership up to date", async () => {
  // Given an app with an exact route hostname
  const service = Object.values(plan.services)[0];
  if (service === undefined) throw new TypeError("fixture plan has no service");
  const routed: AppPlan = makeAppPlanFixture({
    ...plan,
    routes: [
      {
        hostname: `${plan.slug}.lndo.site`,
        priority: 2,
        scheme: "http",
        service: service.name,
        backend: { service: service.name, protocol: "http", port: 80 },
      },
    ],
    primaryService: plan.primaryService,
  });
  const calls: string[] = [];
  const harness = makeHarness({ plannedApp: routed });

  // When the app starts
  await Effect.runPromise(
    startApp(
      {},
      { plan: routed, root: routed.root, app: { kind: "user", id: routed.id, root: routed.root } },
    ).pipe(
      Effect.provideService(RouterService, {
        ...TestRouterService,
        reconcileAppNetworks: Effect.sync(() => {
          calls.push("reconcile");
          return { failed: [] };
        }),
      }),
      Effect.provide(harness.layer),
    ),
  );

  // Then the router's app networks are reconciled once the app's routes are published
  expect(calls).toEqual(["reconcile"]);
});
