import type { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import type { GlobalPluginManifests } from "@lando/engine/plugins/global-manifests";
import type { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type { ConfigTranslatorRegistry, PluginRegistry } from "@lando/sdk/services";
import { Context, type Effect, type Scope } from "effect";

export type PluginGraphServices =
  | PluginContributionGraph
  | PluginRegistry
  | GlobalPluginManifests
  | ConfigTranslatorRegistry;

/** Rebuilds the plugin graph and its registries after a plugin is installed during the same invocation. */
export class PluginGraphRefresh extends Context.Service<
  PluginGraphRefresh,
  {
    readonly refresh: Effect.Effect<
      Context.Context<PluginGraphServices>,
      ConfigError | LandoRuntimeBootstrapError,
      Scope.Scope
    >;
  }
>()("@lando/core/PluginGraphRefresh") {}
