import { expect, test } from "bun:test";
import { PluginManifest, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { TestRouterService, TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Schema } from "effect";

import { globalStart } from "../../src/operations/global-start.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const routerManifest = Schema.decodeUnknownSync(PluginManifest)({
  name: "@lando/proxy-test",
  version: "4.0.0",
  api: 4,
  contributes: {
    routerServices: [
      {
        id: TestRouterService.id,
        module: "./router.ts",
        defaultFor: { platform: ["linux", "darwin", "win32"] },
        requires: { globalServices: [TestRouterService.id] },
      },
    ],
  },
});

test.each([
  { selected: undefined, reconciles: true },
  { selected: ["mailpit"], reconciles: false },
])(
  "a global start that starts the router brings its app-network membership up to date ($selected)",
  async ({ selected, reconciles }) => {
    // Given the router and another global service
    const calls: string[] = [];
    const routedApp = {
      ...plan,
      router: { enabled: true, id: TestRouterService.id },
      routes: [
        {
          hostname: "app.lndo.site",
          priority: 100,
          scheme: "http" as const,
          service: ServiceName.make("web"),
          backend: { service: ServiceName.make("web"), protocol: "http" as const, port: 80 },
        },
      ],
    };
    const harness = makeHarness({
      globalServiceIds: [TestRouterService.id, "mailpit"],
      providerOverrides: {
        capabilities: { ...TestRuntimeProvider.capabilities, appNetworkAttach: true },
        appliedPlans: Effect.succeed([appliedPlanRecord(routedApp)]),
        reconcileAppNetworks: (target, apps, aliases) =>
          Effect.sync(() => {
            calls.push(`${target.service}:${apps.map((a) => a.id).join(",")}:${aliases.join(",")}`);
            return { failed: [] };
          }),
      },
    });

    // When global start runs for every service, or only for the other one
    await Effect.runPromise(
      globalStart(selected === undefined ? {} : { services: selected }).pipe(
        Effect.provideService(
          PluginRegistry,
          PluginRegistry.of({
            list: Effect.succeed([routerManifest]),
            declaredProviderCapabilities: () => TestRuntimeProvider.capabilities,
            load: () => Effect.die("unused"),
            loadServiceType: () => Effect.die("unused"),
            loadServiceFeature: () => Effect.die("unused"),
            loadAppFeature: () => Effect.die("unused"),
          }),
        ),
        Effect.provide(harness.layer),
      ),
    );

    // Then only a start that applied the router reconciles its app networks
    expect(calls).toEqual(reconciles ? [`${TestRouterService.id}:${plan.id}:app.lndo.site`] : []);
  },
);
