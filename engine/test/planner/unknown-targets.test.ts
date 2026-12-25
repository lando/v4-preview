import { expect, test } from "bun:test";
import { LandofileShape } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { planTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

test("an app with targets a run would refuse still plans, so it can start and stop", async () => {
  // Given a typo in every kind of target, and two wildcard routes with no defined winner
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "unknown-targets",
    services: {
      web: { type: "nginx", routes: ["*.unknown-targets.lndo.site"] },
      docs: { type: "nginx", routes: ["docs-*.unknown-targets.lndo.site"] },
    },
    tooling: {
      build: { service: "wbe", cmd: "make" },
      wipe: { service: "web", cmd: "true", destructive: true },
      parked: { service: "web", cmd: "true", disabled: true },
    },
    events: {
      "post-start": [
        { cmd: "true", service: "wbe" },
        { task: "biuld" },
        { command: "start" },
        { task: "parked" },
        { task: "wipe" },
        { command: "db:creds:apply" },
        { command: "app:rebuild" },
        { command: "app:start" },
      ],
      "pre-stop": [{ cmd: "true", service: "wbe" }],
    },
  });
  // When
  const plan = await Effect.runPromise(
    Effect.flatMap(AppPlanner, (planner) =>
      planTestLandofile(planner, landofile, TestRuntimeProvider.capabilities),
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(
          Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, pathsServiceLayer())),
        ),
      ),
    ),
  );
  // Then
  expect(plan.events?.["post-start"]).toHaveLength(8);
  expect(plan.events?.["pre-stop"]).toHaveLength(1);
  // The tie changes neither route's rank.
  expect(
    new Set(plan.routes.filter(({ scheme }) => scheme === "https").map(({ priority }) => priority)).size,
  ).toBe(1);
});
