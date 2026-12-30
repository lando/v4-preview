import type { ConfigUpgrade } from "@lando/sdk/schema";
import { ConfigUpgrade as ConfigUpgradeSchema } from "@lando/sdk/schema";
import { Effect, Option, Result, Schema } from "effect";
import { bundledPluginModules } from "../composition.ts";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { makePluginCapabilityIndex } from "../plugins/module-set.ts";

export const registeredConfigUpgrades = Effect.fnUntraced(function* () {
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  const modules = Option.isSome(graph)
    ? graph.value.plugins.flatMap((plugin) => (plugin.entry === undefined ? [] : [plugin.entry]))
    : bundledPluginModules();
  const index = makePluginCapabilityIndex(modules);
  if (Result.isFailure(index)) return yield* Effect.fail(index.failure);
  const decoded: ConfigUpgrade[] = [];
  for (const entry of index.success.configUpgrades.values()) {
    const parsed = Schema.decodeUnknownResult(ConfigUpgradeSchema)(entry);
    if (Result.isFailure(parsed)) continue;
    decoded.push(parsed.success);
  }
  return decoded.sort((left, right) => left.id.localeCompare(right.id));
});
