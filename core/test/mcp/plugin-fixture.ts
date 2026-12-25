import { bundledPluginModules } from "@lando/engine/composition";
import {
  type GraphCommandCandidate,
  PluginContributionGraph,
  pluginCommandCandidates,
} from "@lando/engine/plugins/contribution-graph";
import { makeMcpAllowPolicy } from "@lando/mcp/catalog";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { type CommandContribution, type DeprecationNotice, PluginManifest } from "@lando/sdk/schema";
import { Context, Effect, Result } from "effect";
import "../../src/runtime/bundled-plugins";
import { Schema } from "effect";
import { mcpRegistryWithPlugins } from "../../src/cli/commands/meta/mcp-plugins";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp-registry";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";

export const bundledMcpRegistry = () => {
  const plugins = bundledPluginModules().map((module) => ({
    manifest: module.manifest,
    module,
    source: "bundled" as const,
  }));
  const graph = {
    plugins,
    globalPlugins: plugins,
    commands: Result.getOrThrow(pluginCommandCandidates(plugins)),
    certificateAuthorities: [],
    hostContext: Context.empty(),
  };
  return mcpRegistryWithPlugins(
    mcpRegistryFromBuiltIns(loadedBuiltIns),
    makeMcpAllowPolicy({ defaults: [], allow: graph.commands.map(({ id }) => id) }),
  ).pipe(Effect.provideService(PluginContributionGraph, graph));
};

export const pluginFixtureGraph = (
  spec: ExecutableCommandSpec,
  options: {
    readonly source?: GraphCommandCandidate["source"];
    readonly mcpAllowed?: boolean;
    readonly destructive?: CommandContribution["destructive"];
    readonly deprecated?: DeprecationNotice;
  } = {},
) => {
  const source = options.source ?? "user";
  const descriptor = {
    id: spec.id,
    summary: spec.summary ?? "Fixture command",
    mcpAllowed: options.mcpAllowed ?? true,
    ...(options.destructive === undefined ? {} : { destructive: options.destructive }),
    ...(options.deprecated === undefined ? {} : { deprecated: options.deprecated }),
  };
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/mcp",
    version: "1.0.0",
    api: 4,
    contributes: { commands: [descriptor] },
  });
  const plugins = [{ manifest, source }];
  return {
    plugins,
    globalPlugins: source === "app" ? [] : plugins,
    certificateAuthorities: [],
    hostContext: Context.empty(),
    commands: [
      { id: spec.id, pluginName: String(manifest.name), source, descriptor, load: async () => spec },
    ],
  };
};
