import { join } from "node:path";
import * as EngineLandofileServiceLayer from "@lando/engine/services/landofile-live";
import { makeLandoPaths } from "@lando/paths";
import { ManagedFileTransactionGuard, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer } from "effect";

export const layerTransactionGuard = Layer.succeed(
  ManagedFileTransactionGuard,
  ManagedFileTransactionGuard.of({
    assertReadable: () => Effect.void,
    ensureConsistent: () => Effect.void,
    pending: () => Effect.succeed(null),
  }),
);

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

const TestLandofileDependencies = Layer.merge(layerTransactionGuard, testStateStoreLayer);

export const layer = EngineLandofileServiceLayer.layerDefault.pipe(Layer.provide(TestLandofileDependencies));

export const layerWithInputs = (inputs: Parameters<typeof EngineLandofileServiceLayer.layer>[0]) =>
  EngineLandofileServiceLayer.layer(inputs).pipe(Layer.provide(TestLandofileDependencies));
