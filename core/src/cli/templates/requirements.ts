import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { templateRequirement, validateTemplateChecks } from "@lando/scaffold/template";
import { Effect, Option } from "effect";
import type { ResolvedTemplateApplication } from "./questions";

const missingPlugin = (name: string) =>
  templateRequirement(`This template requires plugin ${name}.`, `Run lando plugin:add ${name} and retry.`);

export const checkTemplateRequirements = Effect.fn("Template.checkRequirements")(function* (
  applications: Iterable<ResolvedTemplateApplication>,
  runChecks: boolean,
) {
  const required = new Set<string>();
  for (const { template, scopes } of applications) {
    if (scopes === undefined) continue;
    for (const name of template.source.requires?.plugins ?? []) required.add(name);
    if (runChecks) yield* validateTemplateChecks(template.source, scopes);
  }
  if (required.size === 0) return;
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  if (Option.isSome(graph)) {
    for (const plugin of graph.value.plugins) required.delete(plugin.manifest.name);
  }
  const { value: missing } = required.values().next();
  if (missing === undefined) return;
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(missing))
    return yield* templateRequirement("Invalid required plugin name.", "Use a registry package name.");
  return yield* missingPlugin(missing);
});
