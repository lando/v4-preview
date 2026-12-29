export * from "@lando/state-store/testing";
export { recordCreatedVolume } from "../lifecycle/volume-initialization.ts";
export { advanceProvision } from "../operations/worktree-provision.ts";

import { type LandoRoots, type RuntimeProviderShape, VolumeReceipts } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Option } from "effect";
import { volumeReceiptsLayer } from "../lifecycle/volume-removal.ts";

export const withTestVolumeLocks = (
  provider: RuntimeProviderShape,
  roots?: LandoRoots,
): RuntimeProviderShape => {
  const { layer: storeLayer } = makeTestStateStore(roots === undefined ? {} : { roots });
  const provideTestServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(VolumeReceipts).pipe(
      Effect.flatMap((port) =>
        effect.pipe(
          Effect.provide(Option.isSome(port) ? storeLayer : Layer.merge(storeLayer, volumeReceiptsLayer)),
        ),
      ),
    );
  const cleanup = provider.cleanupOwnedResources;
  return {
    ...provider,
    bringDown: (target, options) => provideTestServices(provider.bringDown(target, options)),
    ...(cleanup === undefined
      ? {}
      : {
          cleanupOwnedResources: (root, options) => provideTestServices(cleanup(root, options)),
        }),
  };
};
