import { join } from "node:path";
import * as EngineLandofileServiceLayer from "@lando/engine/services/landofile-live";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Layer } from "effect";

export const testStateStoreLayer = Layer.succeed(
  StateStore,
  makeStateStore({
    privateFileAccess: {
      enforce: async () => undefined,
      verify: async () => undefined,
    },
  }),
);

export const appConfigWriteTestLayer = (directory: string) =>
  Layer.mergeAll(
    testStateStoreLayer,
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: join(directory, "config-state") })),
    PrivateFileAccessService.layer,
  );

export const layer = EngineLandofileServiceLayer.layerDefault.pipe(Layer.provide(testStateStoreLayer));

export const layerWithInputs = (inputs: Parameters<typeof EngineLandofileServiceLayer.layer>[0]) =>
  EngineLandofileServiceLayer.layer(inputs).pipe(Layer.provide(testStateStoreLayer));
