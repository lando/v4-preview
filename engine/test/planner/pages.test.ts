import { expect, test } from "bun:test";
import { type LandofileShape, ProviderId, ServiceName } from "@lando/sdk/schema";
import { AppPlanner, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const provider = ProviderId.make("host-engine");

const plan = (pages: LandofileShape["pages"]) =>
  Effect.runPromise(
    AppPlanner.use((planner) =>
      planner.plan(
        literalTestLandofile({
          name: "shop",
          services: { [ServiceName.make("web")]: { type: "nginx" } },
          ...(pages === undefined ? {} : { pages }),
        }),
        { purpose: "create" },
      ),
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(
          Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer, pathsServiceLayer())),
        ),
      ),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          select: () => Effect.succeed({ ...makeTestRuntimeProvider(), id: provider }),
        }),
      ),
      Effect.provideService(HostProviderOverride, provider),
      Effect.provide(TestClock.layer()),
    ),
  );

// The plan is what a start applies, records, and compares, so an equal plan means nothing to change.
test("pages never change the app's plan, even on a service it does not have", async () => {
  const without = await plan(undefined);
  expect(DateTime.isDateTime(without.metadata.resolvedAt)).toBe(true);
  expect(await plan({ admin: "admin/", mail: { service: ServiceName.make("mailpit") } })).toEqual(without);
});
