import { makeAppGraph } from "@lando/engine/app/handle";
import { bundledPluginModules } from "@lando/engine/composition";
import { EventService } from "@lando/sdk/services";
import { Context, Layer } from "effect";
import { BUILT_IN_COMMAND_IDS } from "../../cli/built-in-command-meta.ts";
import * as EventCommandExecutorLayer from "../../cli/event-command-executor.ts";
import type { MinimalBootstrapLayerInputs } from "./minimal.ts";
import { makeProviderBootstrapBaseLayer } from "./provider.ts";

export const makeAppBootstrapLayer = (inputs: MinimalBootstrapLayerInputs) =>
  makeAppGraph({
    providerGraph: makeProviderBootstrapBaseLayer(inputs),
    bundledPluginModules,
    commandIds: BUILT_IN_COMMAND_IDS,
    eventCommandExecutor: EventCommandExecutorLayer.layer,
  }).pipe(Layer.tap((context) => inputs.lifecycle.complete("app", Context.get(context, EventService))));
