import { expect, test } from "bun:test";
import type { AppPlan } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { TestRouterService } from "@lando/sdk/test";
import { Effect } from "effect";

import { startApp } from "../../src/operations/start.ts";
import { appliedPlanRecord, makeHarness, plan } from "./start-progress-topology-support.ts";

test("a start that removes every route takes the router off the app network it joined before", async () => {
  // Given an app applied with an exact route hostname whose Landofile now publishes none
  const service = Object.values(plan.services)[0];
  if (service === undefined) throw new TypeError("fixture plan has no service");
  const routed: AppPlan = {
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
  };
  const calls: string[] = [];
  const harness = makeHarness({ resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(routed)) });

  // When the app starts
  await Effect.runPromise(
    startApp({}, { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } }).pipe(
      Effect.provideService(RouterService, {
        ...TestRouterService,
        attachAppNetwork: (app) => Effect.sync(() => void calls.push(`attach:${app.id}`)),
        detachAppNetwork: (app) =>
          Effect.sync(() => void calls.push(`detach:${app.id}:${app.routes.length}`)),
      }),
      Effect.provide(harness.layer),
    ),
  );

  // Then the router leaves the network the previously applied plan put it on
  expect(calls).toEqual([`detach:${plan.id}:1`]);
});
