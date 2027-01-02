import { PluginDescriptorMismatchError } from "@lando/sdk/errors";
import type { ConfigUpgrade } from "@lando/sdk/schema";
import { Effect, Option } from "effect";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";

export const registeredConfigUpgrades = Effect.gen(function* () {
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  const plugins = Option.isSome(graph) ? graph.value.plugins : [];
  const owned = new Map<string, { readonly pluginName: string; readonly upgrade: ConfigUpgrade }>();
  for (const { manifest } of plugins)
    for (const upgrade of manifest.contributes?.configUpgrades ?? []) {
      const { id } = upgrade;
      const owner = owned.get(id);
      if (owner !== undefined)
        return yield* new PluginDescriptorMismatchError({
          pluginName: manifest.name,
          kind: "configUpgrades",
          declared: [id],
          provided: [id],
          message: `Plugins ${owner.pluginName} and ${manifest.name} both declare config upgrade ${id}.`,
          remediation: `Disable one of them, or rename ${id} in its plugin manifest.`,
        });
      owned.set(id, { pluginName: manifest.name, upgrade });
    }
  return [...owned.values()]
    .map(({ upgrade }) => upgrade)
    .sort((left, right) => left.id.localeCompare(right.id));
});
