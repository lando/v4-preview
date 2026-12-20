import { realpath } from "node:fs/promises";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import {
  TemplateRequirementError,
  templateRequirement,
  validateTemplateChecks,
} from "@lando/scaffold/template";
import type { PluginLoadError } from "@lando/sdk/errors";
import { Effect, Option } from "effect";
import { makeInteractionPrompter } from "../../interaction/prompter";
import { pluginAdd } from "../commands/plugin-add";
import type { PluginGraphRefresh } from "../plugin-graph-refresh";
import type { ResolvedTemplateApplication } from "./questions";

export const missingPlugin = (name: string) =>
  templateRequirement(`This template requires plugin ${name}.`, `Run lando plugin:add ${name} and retry.`);

const inactivePlugin = (name: string, cause: PluginLoadError) =>
  new TemplateRequirementError({
    message: `Required plugin ${name} is installed but did not load.`,
    remediation: `${cause.remediation} Or run lando plugin:remove ${name} and retry.`,
    cause,
  });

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
      if (plugin.loadFailure !== undefined)
        return yield* inactivePlugin(plugin.manifest.name, plugin.loadFailure);
      required.delete(plugin.manifest.name);
    }
  }
  for (const missing of required) {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(missing))
      return yield* templateRequirement("Invalid required plugin name.", "Use a registry package name.");
  }
  return [...required];
});

const unselectedPlugin = (name: string, version: string) =>
  templateRequirement(
    `Plugin ${name}@${version} was installed, but Lando did not select it.`,
    `A plugin with the same name from another scope, such as the app's own plugins, may take precedence. Resolve that, or run lando plugin:remove ${name}, then retry.`,
  );

/**
 * Installs each missing required plugin after its trust prompt and checks that a fresh plugin graph
 * selects and loads the installed copy before the next one is offered.
 */
export const installTemplatePlugins = Effect.fn("Template.installPlugins")(function* (
  missing: ReadonlyArray<string>,
  refresh: typeof PluginGraphRefresh.Service,
) {
  // The trust prompt runs on its own promise, so end it when this command stops.
  const cancel = new AbortController();
  yield* Effect.addFinalizer(() => Effect.sync(() => cancel.abort()));
  const interaction = yield* makeInteractionPrompter(cancel.signal);
  const installed: Array<{ readonly name: string; readonly version: string }> = [];
  for (const name of missing) {
    const { entry, pluginVersion: version } = yield* pluginAdd({
      spec: name,
      requiredPackage: name,
      interaction,
    });
    const path = yield* Effect.tryPromise({
      try: () => realpath(entry),
      catch: () => unselectedPlugin(name, version),
    });
    const graph = yield* refresh.refresh;
    const loaded = graph.plugins.find(
      (candidate) =>
        candidate.manifest.name === name &&
        candidate.manifest.version === version &&
        candidate.source === "user" &&
        candidate.packageRoot?.canonical === path,
    );
    if (loaded === undefined) return yield* unselectedPlugin(name, version);
    if (loaded.loadFailure !== undefined) return yield* inactivePlugin(name, loaded.loadFailure);
    installed.push({ name, version });
  }
  return installed;
});
