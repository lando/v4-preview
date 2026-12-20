import { bundledPluginModules } from "@lando/engine/composition";
import * as DeprecationPluginRegistry from "@lando/engine/deprecation/plugin-registry";
import * as ConfigTranslatorRegistryLayer from "@lando/engine/plugins/config-translator-registry";
import * as PluginContributionGraphLayer from "@lando/engine/plugins/contribution-graph";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { EventService } from "@lando/sdk/services";
import { Context, Effect, Layer, Scope } from "effect";
import { BuiltInCommandCatalog } from "../../cli/built-in-command-catalog-service.ts";
import { builtInCommandEntries } from "../../cli/built-in-command-registry.ts";
import { PluginGraphRefresh } from "../../cli/plugin-graph-refresh.ts";
import { type MinimalBootstrapLayerInputs, minimalBootstrapLayerFor } from "./minimal.ts";

export const makePluginsBootstrapBaseLayer = <R>(inputs: MinimalBootstrapLayerInputs<R>) => {
  const minimalRuntimeGraph = minimalBootstrapLayerFor(inputs);
  const minimalRuntimeLayer = Layer.suspend(() => minimalRuntimeGraph);
  const pluginGraphLayers = <ROut extends Layer.Success<typeof minimalRuntimeLayer> | R, E, RIn>(
    runtime: Layer.Layer<ROut, E, RIn>,
  ) => {
    const contributionGraphLayer = PluginContributionGraphLayer.PluginContributionGraph.layer<R>(
      {
        layers: inputs.pluginLayers,
        manifests: inputs.pluginManifests,
        discovery: inputs.pluginDiscovery,
        externalImports: inputs.externalImports,
        cwd: inputs.cwd,
      },
      bundledPluginModules(),
    ).pipe(Layer.provide(runtime));
    const pluginRegistryLayer = PluginRegistryLayer.layerWith(
      inputs.pluginDiscovery,
      bundledPluginModules(),
    ).pipe(Layer.provide(Layer.merge(runtime, contributionGraphLayer)));
    const configTranslatorRegistryLayer = ConfigTranslatorRegistryLayer.layerWith(bundledPluginModules()).pipe(
      Layer.provide(Layer.merge(runtime, contributionGraphLayer)),
    );
    return Layer.mergeAll(contributionGraphLayer, pluginRegistryLayer, configTranslatorRegistryLayer);
  };
  const pluginGraphLayer = pluginGraphLayers(minimalRuntimeLayer);
  const deprecationRegistryLayer = DeprecationPluginRegistry.layer.pipe(
    Layer.provide(Layer.mergeAll(minimalRuntimeLayer, pluginGraphLayer)),
  );
  // A refresh rebuilds only the plugin graph and its registries over this invocation's runtime services.
  const refreshLayer = Layer.effect(
    PluginGraphRefresh,
    Effect.map(Effect.context<Layer.Success<typeof minimalRuntimeLayer> | R>(), (runtime) =>
      PluginGraphRefresh.of({
        refresh: Effect.flatMap(Scope.Scope, (scope) =>
          Layer.buildWithScope(Layer.fresh(pluginGraphLayers(Layer.succeedContext(runtime))), scope),
        ),
      }),
    ),
  ).pipe(Layer.provide(minimalRuntimeLayer));
  return Layer.mergeAll(
    minimalRuntimeLayer,
    pluginGraphLayer,
    deprecationRegistryLayer,
    refreshLayer,
    Layer.suspend(() => BuiltInCommandCatalog.layerWith(builtInCommandEntries)),
  ).pipe(Layer.tap((context) => inputs.lifecycle.complete("plugins", Context.get(context, EventService))));
};
