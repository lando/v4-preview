import { realpath } from "node:fs/promises";
import {
  type LoadedPluginContribution,
  PluginContributionGraph,
} from "@lando/engine/plugins/contribution-graph";
import { templateRequirement, validateTemplateChecks } from "@lando/scaffold/template";
import { InteractionService } from "@lando/sdk/services";
import { Context, Effect, Option } from "effect";
import { makePromiseInteractionPrompter } from "../../interaction/prompter";
import { pluginAdd } from "../commands/plugin-add";
import type { PluginGraphRefresh, PluginGraphServices } from "../plugin-graph-refresh";
import type { ResolvedTemplateApplication } from "./questions";

export const missingPlugin = (name: string) =>
  templateRequirement(`This template requires plugin ${name}.`, `Run lando plugin:add ${name} and retry.`);

const inactivePlugin = (plugin: LoadedPluginContribution) =>
  templateRequirement(
    `Required plugin ${plugin.manifest.name} is installed but did not load${plugin.loadFailure === undefined ? "." : `: ${plugin.loadFailure.message}`}`,
    `Run lando doctor for details, or run lando plugin:remove ${plugin.manifest.name} and retry.`,
  );

export const missingTemplatePlugins = Effect.fn("Template.checkRequirements")(function* (
  applications: Iterable<ResolvedTemplateApplication>,
  runChecks: boolean,
) {
  const required = new Set<string>();
  for (const { template, scopes } of applications) {
    if (scopes === undefined) continue;
    for (const name of template.source.requires?.plugins ?? []) required.add(name);
    if (runChecks) yield* validateTemplateChecks(template.source, scopes);
  }
  if (required.size === 0) return [];
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  if (Option.isSome(graph)) {
    for (const plugin of graph.value.plugins) {
      if (!required.has(plugin.manifest.name)) continue;
      if (plugin.loadFailure !== undefined) return yield* inactivePlugin(plugin);
      required.delete(plugin.manifest.name);
    }
  }
  for (const missing of required) {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(missing))
      return yield* templateRequirement("Invalid required plugin name.", "Use a registry package name.");
  }
  return [...required];
});

export type RecordedTemplatePlugin = {
  readonly version: string;
  readonly status: "active" | "inactive" | "unverified";
};

/**
 * Installs each missing required plugin after its trust prompt and returns the refreshed plugin
 * services, failing unless every installed copy is the one the refreshed graph loaded.
 */
export const installTemplatePlugins = Effect.fn("Template.installPlugins")(function* (
  missing: ReadonlyArray<string>,
  refresh: typeof PluginGraphRefresh.Service,
  recorded: Map<string, RecordedTemplatePlugin>,
) {
  const interaction = yield* InteractionService;
  const installed = new Map<string, { readonly version: string; readonly path: string }>();
  let refreshed: Context.Context<PluginGraphServices> | undefined;
  for (const name of missing) {
    const result = yield* pluginAdd({
      spec: name,
      requiredPackage: name,
      interaction: makePromiseInteractionPrompter(interaction),
    });
    recorded.set(name, { version: result.pluginVersion, status: "unverified" });
    const packageRoot = result.entry;
    const path = yield* Effect.tryPromise({
      try: () => realpath(packageRoot),
      catch: () => missingPlugin(name),
    });
    installed.set(name, { version: result.pluginVersion, path });
    refreshed = yield* refresh.refresh;
    const graph = Context.get(refreshed, PluginContributionGraph);
    for (const [plugin, identity] of installed) {
      const loaded = graph.plugins.find(
        (candidate) =>
          candidate.manifest.name === plugin &&
          candidate.manifest.version === identity.version &&
          candidate.source === "user" &&
          candidate.packageRoot?.canonical === identity.path,
      );
      const active = loaded !== undefined && loaded.loadFailure === undefined;
      recorded.set(plugin, { version: identity.version, status: active ? "active" : "inactive" });
      if (!active) return yield* loaded === undefined ? missingPlugin(plugin) : inactivePlugin(loaded);
    }
  }
  return refreshed ?? Context.empty();
});
