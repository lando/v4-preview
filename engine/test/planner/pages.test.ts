import { expect, test } from "bun:test";
import { ProviderId } from "@lando/sdk/schema";
import { AppPlanner, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const provider = ProviderId.make("host-engine");

const plan = (pages?: Readonly<Record<string, unknown>>) =>
  Effect.runPromise(
    compileTestLandofile({
      name: "shop",
      services: { web: { type: "nginx" }, mail: { type: "mailpit" } },
      ...(pages === undefined ? {} : { pages }),
    }).pipe(
      Effect.flatMap((landofile) =>
        AppPlanner.use((planner) => planner.plan(landofile, { purpose: "create" })),
      ),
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

test("the plan carries resolved pages in the order written and changes nothing else", async () => {
  const without = await plan();
  expect(without).not.toHaveProperty("pages");
  const { pages, ...rest } = await plan({
    zoo: "{{ app.name }}/zoo",
    admin: "admin/",
    mail: { service: "mail" },
    inbox: { service: "mail", path: "at/{{ router.defaultDomain }}" },
    later: { service: "not-here" },
  });
  expect<unknown>(pages).toEqual([
    { name: "zoo", path: "shop/zoo" },
    { name: "admin", path: "admin/" },
    { name: "mail", service: "mail", path: "" },
    { name: "inbox", service: "mail", path: "at/lndo.site" },
    { name: "later", service: "not-here", path: "" },
  ]);
  expect<unknown>(rest).toEqual(without);
});

test.each(["${secret:TOKEN}", "{{ services.web.url }}/x"])("refuses %s in a page", async (path) => {
  await expect(plan({ admin: path })).rejects.toThrow(/not supported at pages\.admin/u);
});
