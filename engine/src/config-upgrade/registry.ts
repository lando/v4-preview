import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { ConfigUpgrade } from "@lando/sdk/schema";
import { ConfigUpgrade as ConfigUpgradeSchema, PluginManifest } from "@lando/sdk/schema";
import { Logger } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { bundledPluginModules } from "../composition.ts";
import { type LoadedPluginContribution, PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { makePluginCapabilityIndex } from "../plugins/module-set.ts";

const isPluginModule = (entry: unknown): entry is LandoPluginModule =>
  typeof entry === "object" &&
  entry !== null &&
  "name" in entry &&
  typeof entry.name === "string" &&
  "manifest" in entry &&
  Schema.is(PluginManifest)(entry.manifest);

const nestedPlugin = (module: unknown): unknown =>
  typeof module === "object" && module !== null && "plugin" in module ? module.plugin : undefined;

/** Bundled plugins put the descriptor on `entry`; linked installs import `{ plugin }`. */
export const pluginModuleForConfigUpgrades = (
  plugin: LoadedPluginContribution,
): LandoPluginModule | undefined => {
  const carriers = [plugin.entry, plugin.module, nestedPlugin(plugin.module)];
  for (const carrier of carriers) {
    if (isPluginModule(carrier) && carrier.configUpgrades !== undefined) return carrier;
  }
  return carriers.find(isPluginModule);
};

export const registeredConfigUpgrades = Effect.fnUntraced(function* () {
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  const modules = Option.isSome(graph)
    ? graph.value.plugins.flatMap((plugin) => {
        const module = pluginModuleForConfigUpgrades(plugin);
        return module === undefined ? [] : [module];
      })
    : bundledPluginModules();
  const index = makePluginCapabilityIndex(modules);
  if (Result.isFailure(index)) return yield* Effect.fail(index.failure);
  const decoded: ConfigUpgrade[] = [];
  const logger = yield* Effect.serviceOption(Logger);
  for (const entry of index.success.configUpgrades.values()) {
    const parsed = Schema.decodeUnknownResult(ConfigUpgradeSchema)(entry);
    if (Result.isFailure(parsed)) {
      const id = typeof entry === "object" && entry !== null && "id" in entry ? String(entry.id) : "unknown";
      if (Option.isSome(logger)) {
        yield* logger.value.warn(`Ignoring invalid config upgrade ${id}.`).pipe(Effect.ignore);
      }
      continue;
    }
    decoded.push(parsed.success);
  }
  return decoded.sort((left, right) => left.id.localeCompare(right.id));
});
