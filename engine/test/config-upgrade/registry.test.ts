import { describe, expect, test } from "bun:test";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { Logger } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import {
  pluginModuleForConfigUpgrades,
  registeredConfigUpgrades,
} from "../../src/config-upgrade/registry.ts";
import { FIXTURE_UPGRADE_ID, fixturePluginModule, fixtureUpgrade } from "./fixture.ts";

const emptyGraph = {
  globalPlugins: [],
  certificateAuthorities: [],
  commands: [],
  hostContext: Context.empty(),
};

describe("pluginModuleForConfigUpgrades", () => {
  test("reads definePlugin exports on a linked install namespace", () => {
    const module = fixturePluginModule();
    expect(
      pluginModuleForConfigUpgrades({
        source: "user",
        manifest: module.manifest,
        module: { plugin: module },
      }),
    ).toBe(module);
  });

  test("prefers a bundled entry over a namespace plugin", () => {
    const entry = fixturePluginModule();
    const nested = fixturePluginModule([]);
    expect(
      pluginModuleForConfigUpgrades({
        source: "bundled",
        manifest: entry.manifest,
        entry,
        module: { plugin: nested },
      }),
    ).toBe(entry);
  });
});

describe("registeredConfigUpgrades", () => {
  test("lists upgrades from a linked plugin that only exports plugin", async () => {
    const module = fixturePluginModule();
    const entries = await Effect.runPromise(
      registeredConfigUpgrades().pipe(
        Effect.provideService(
          PluginContributionGraph,
          PluginContributionGraph.of({
            ...emptyGraph,
            plugins: [
              {
                source: "user",
                manifest: module.manifest,
                module: { plugin: module },
              },
            ],
          }),
        ),
      ),
    );
    expect(entries.map((entry) => entry.id)).toEqual([FIXTURE_UPGRADE_ID]);
  });

  test("warns and skips an invalid registry entry", async () => {
    const warnings: string[] = [];
    const module = fixturePluginModule([
      fixtureUpgrade,
      { ...fixtureUpgrade, id: "not-namespaced" } as typeof fixtureUpgrade,
    ]);
    const entries = await Effect.runPromise(
      registeredConfigUpgrades().pipe(
        Effect.provideService(
          PluginContributionGraph,
          PluginContributionGraph.of({
            ...emptyGraph,
            plugins: [{ source: "user", manifest: module.manifest, module: { plugin: module } }],
          }),
        ),
        Effect.provide(
          Layer.succeed(
            Logger,
            Logger.of({
              debug: () => Effect.void,
              info: () => Effect.void,
              warn: (message: string) => Effect.sync(() => warnings.push(message)),
              error: () => Effect.void,
            }),
          ),
        ),
      ),
    );
    expect(entries.map((entry) => entry.id)).toEqual([FIXTURE_UPGRADE_ID]);
    expect(warnings).toEqual(["Ignoring invalid config upgrade not-namespaced."]);
  });
});
