import { StateStore } from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Layer } from "effect";
import * as EngineLandofileServiceLayer from "../../src/services/landofile-live.ts";

const testStateStoreLayer = Layer.succeed(
  StateStore,
  makeStateStore({
    privateFileAccess: {
      enforce: async () => undefined,
      verify: async () => undefined,
    },
  }),
);

export const layer = EngineLandofileServiceLayer.layerDefault.pipe(Layer.provide(testStateStoreLayer));
