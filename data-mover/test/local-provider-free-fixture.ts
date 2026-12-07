import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { AbsolutePath, type DataTransferSpec } from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  type LandoEvent,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, type Scope, Stream } from "effect";
import { layer } from "../src/service.ts";

export const runLocal = <A, E>(
  dir: string,
  effect: Effect.Effect<A, E, DataMover | Scope.Scope>,
  onEvent?: (event: LandoEvent) => void,
) => {
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.die("Local copy must not enumerate providers"),
    capabilities: Effect.die("Local copy must not inspect provider capabilities"),
    appliedPlansFor: () => Effect.die("Local copy must not inspect applied plans"),
    resolveAppliedPlan: () => Effect.die("Local copy must not resolve a provider"),
    resolveTeardownEvidence: () => Effect.die("Local copy must not resolve teardown"),
    select: () => Effect.die("Local copy must not select a provider"),
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dir })),
    Layer.succeed(RuntimeProviderRegistry, registry),
    RedactionService.layer,
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) => Effect.sync(() => onEvent?.(event)),
        subscribe: () => Stream.empty,
        subscribeQueue: Effect.never,
        waitFor: () => Effect.never,
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      }),
    ),
  );
  return Effect.runPromise(
    Effect.scoped(withAppDiscovery(dir, effect)).pipe(
      Effect.provide(layer.pipe(Layer.provide(dependencies))),
    ),
  );
};

export const hostTransfer = (from: string, to: string): DataTransferSpec => ({
  from: { _tag: "hostPath", path: AbsolutePath.make(from) },
  to: { _tag: "hostPath", path: AbsolutePath.make(to) },
  overwrite: true,
});

export const moveLocal = (transfer: DataTransferSpec) =>
  Effect.flatMap(DataMover, (mover) => mover.transfer(transfer));
