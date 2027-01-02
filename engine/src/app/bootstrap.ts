import { mapFailures } from "@lando/sdk/command-result";
import { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { Layer } from "effect";
import * as GlobalAppRuntimeLayer from "../global-app/runtime.ts";
import * as SubscriberRuntimeLayer from "../lifecycle/subscribers.ts";
import * as DatabaseCredentialConvergenceLayer from "../operations/database-credential-convergence.ts";
import type { EventCommandExecutor } from "../services/event-command-executor.ts";
import * as AppPlannerLayer from "../services/planner.ts";
import * as ProviderExecToolingEngine from "../services/tooling-engine.ts";
import * as RouterServiceRegistryLayer from "../subsystems/proxy/registry.ts";

/** Share one provider base across the app services and install subscribers over the completed graph. */
export const makeAppGraph = <Services, E, R, Catalog>({
  providerGraph,
  bundledPluginModules,
  commandIds,
  eventCommandExecutor,
}: {
  readonly providerGraph: Layer.Layer<Services, E, R>;
  readonly bundledPluginModules: () => ReadonlyArray<LandoPluginModule>;
  readonly commandIds: ReadonlyArray<string>;
  readonly eventCommandExecutor: Layer.Layer<EventCommandExecutor, never, Catalog>;
}) => {
  const providerBase = Layer.suspend(() => providerGraph);
  const appBase = Layer.mergeAll(
    providerBase,
    AppPlannerLayer.layer.pipe(Layer.provide(providerBase)),
    ProviderExecToolingEngine.layer.pipe(Layer.provide(providerBase)),
  );
  const routerRegistryLayer = Layer.fromBuildMemo((memoMap, scope) =>
    Layer.buildWithMemoMap(
      RouterServiceRegistryLayer.RouterServiceRegistry.layerWith(bundledPluginModules()).pipe(
        Layer.provide(appBase),
      ),
      memoMap,
      scope,
    ).pipe(
      mapFailures((cause) =>
        cause instanceof ConfigError
          ? cause
          : new LandoRuntimeBootstrapError({
              message: cause instanceof Error ? cause.message : "RouterService bootstrap failed.",
              stage: "app",
              cause,
              remediation:
                "Check the router plugin routerServices declaration and exported service ids; set defaultRouter to an installed router id.",
            }),
      ),
    ),
  );
  const globalAppRuntimeLayer = GlobalAppRuntimeLayer.layer.pipe(Layer.provide(appBase));
  const routerServiceLayer = Layer.fromBuildMemo((memoMap, scope) =>
    Layer.buildWithMemoMap(
      RouterServiceRegistryLayer.layerSelected.pipe(
        Layer.provide(Layer.mergeAll(appBase, globalAppRuntimeLayer, routerRegistryLayer)),
      ),
      memoMap,
      scope,
    ).pipe(
      mapFailures((cause) =>
        cause instanceof ConfigError
          ? cause
          : new LandoRuntimeBootstrapError({
              message: cause instanceof Error ? cause.message : "RouterService bootstrap failed.",
              stage: "app",
              cause,
              remediation:
                "Set defaultRouter to an installed router id and repair that plugin RouterService layer before retrying.",
            }),
      ),
    ),
  );
  const fullAppBase = Layer.mergeAll(
    appBase,
    globalAppRuntimeLayer,
    routerRegistryLayer,
    routerServiceLayer,
    DatabaseCredentialConvergenceLayer.layer.pipe(Layer.provide(appBase)),
  );
  const eventCommandExecutorLayer = eventCommandExecutor.pipe(Layer.provide(fullAppBase));
  const runtimeAppBase = Layer.merge(fullAppBase, eventCommandExecutorLayer);
  const subscriberRuntimeLayer = SubscriberRuntimeLayer.layerWithPrivateFileAccess(
    bundledPluginModules(),
    commandIds,
  ).pipe(Layer.provide(runtimeAppBase));
  return Layer.merge(runtimeAppBase, subscriberRuntimeLayer);
};
