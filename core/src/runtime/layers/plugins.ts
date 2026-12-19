import { bundledPluginModules } from "@lando/engine/composition";
import * as DeprecationPluginRegistry from "@lando/engine/deprecation/plugin-registry";
import * as ConfigTranslatorRegistryLayer from "@lando/engine/plugins/config-translator-registry";
import * as PluginContributionGraphLayer from "@lando/engine/plugins/contribution-graph";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { EventService } from "@lando/sdk/services";
import { Context, Effect, Layer, type Scope } from "effect";
import { BuiltInCommandCatalog } from "../../cli/built-in-command-catalog-service.ts";
import { builtInCommandEntries } from "../../cli/built-in-command-registry.ts";
import { type MinimalBootstrapLayerInputs, minimalBootstrapLayerFor } from "./minimal.ts";

export class RefreshPluginGraph extends Context.Service<
  RefreshPluginGraph,
  {
    readonly refresh: Effect.Effect<
      PluginContributionGraphLayer.PluginContributionGraphShape,
      unknown,
      Scope.Scope
    >;
  }
>()("@lando/core/RefreshPluginGraph") {}

export const makePluginsBootstrapBaseLayer = <R>(inputs: MinimalBootstrapLayerInputs<R>) => {
  const minimalRuntimeGraph = minimalBootstrapLayerFor(inputs);
  const minimalRuntimeLayer = Layer.suspend(() => minimalRuntimeGraph);
  const contributionGraphLayer = PluginContributionGraphLayer.PluginContributionGraph.layer<R>(
    {
      layers: inputs.pluginLayers,
      manifests: inputs.pluginManifests,
      discovery: inputs.pluginDiscovery,
      externalImports: inputs.externalImports,
      cwd: inputs.cwd,
    },
    bundledPluginModules(),
  ).pipe(Layer.provide(minimalRuntimeLayer));
  const pluginRegistryLayer = PluginRegistryLayer.layerWith(
    inputs.pluginDiscovery,
    bundledPluginModules(),
  ).pipe(Layer.provide(Layer.merge(minimalRuntimeLayer, contributionGraphLayer)));
  const deprecationRegistryLayer = DeprecationPluginRegistry.layer.pipe(
    Layer.provide(Layer.mergeAll(minimalRuntimeLayer, pluginRegistryLayer)),
  );
  const configTranslatorRegistryLayer = ConfigTranslatorRegistryLayer.layerWith(bundledPluginModules()).pipe(
    Layer.provide(Layer.merge(minimalRuntimeLayer, contributionGraphLayer)),
  );
  return Layer.mergeAll(
    minimalRuntimeLayer,
    contributionGraphLayer,
    Layer.succeed(RefreshPluginGraph, {
      refresh: Effect.map(Layer.build(Layer.fresh(contributionGraphLayer)), (context) =>
        Context.get(context, PluginContributionGraphLayer.PluginContributionGraph),
      ),
    }),
    pluginRegistryLayer,
    deprecationRegistryLayer,
    configTranslatorRegistryLayer,
    Layer.suspend(() => BuiltInCommandCatalog.layerWith(builtInCommandEntries)),
  ).pipe(Layer.tap((context) => inputs.lifecycle.complete("plugins", Context.get(context, EventService))));
};
