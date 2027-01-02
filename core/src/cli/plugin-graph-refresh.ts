import type { PluginContributionGraphShape } from "@lando/engine/plugins/contribution-graph";
import type { RuntimeLayerFailure } from "@lando/engine/runtime/runtime-layer-factory";
import { Context, type Effect, type Scope } from "effect";

/**
 * Resolves the plugin graph again over the invocation's runtime services, so a command can check that a
 * plugin it just installed is selected and loads. The invocation keeps the plugins it started with.
 */
export class PluginGraphRefresh extends Context.Service<
  PluginGraphRefresh,
  {
    readonly refresh: Effect.Effect<PluginContributionGraphShape, RuntimeLayerFailure, Scope.Scope>;
  }
>()("@lando/core/PluginGraphRefresh") {}
