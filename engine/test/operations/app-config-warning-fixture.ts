import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, type PluginRegistry, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, type Layer } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";

export const bundledConfigPlugins = Plugins.layerWith({ app: false, user: false }, bundledPluginModules());
export const php = "  app:\n    type: php:8.3\n    xdebug: debug\n";

export const appConfigWarningFixture = (root: () => string) => {
  const file = () => Bun.file(join(root(), ".lando.yml"));
  return {
    file,
    seed: (services: string) => Bun.write(file(), `name: findings\nservices:\n${services}`),
    warned: <A, E>(
      write: Effect.Effect<A, E, StateStore | PathsService | PrivateFileAccessService>,
      registry: Layer.Layer<PluginRegistry> = bundledConfigPlugins,
    ) =>
      captureCommandWarnings(write).pipe(
        Effect.provide(registry),
        Effect.provide(Events.layerRuntime),
        Effect.provide(makeTestStateStore().layer),
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root(), ".state") })),
        Effect.provide(PrivateFileAccessService.layer),
      ),
  };
};
