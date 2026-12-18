import { expect } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError, type ScratchAppError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, LANDO_DATA_ROOT_LABEL, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { ScratchResourceScanner } from "../../src/scratch-app/scanner.ts";

export const scratchId = "scratch-demo-123456";
const paths = makeLandoPaths();
export const labels = {
  "dev.lando.scratch": "TRUE",
  "dev.lando.scratch-id": scratchId,
  [LANDO_DATA_ROOT_LABEL]: paths.roots.userDataRoot,
};
export const service = {
  app: AppId.make(scratchId),
  service: ServiceName.make("app"),
  providerId: ProviderId.make("other"),
  status: "running" as const,
  publications: { status: "unknown" as const },
  containerId: "observed-container",
  labels,
};
export const volume = {
  ref: { app: AppId.make(scratchId), store: "data", scope: "app" as const },
  identity: {
    coordinationKey: "volume-key",
    nativeName: "scratch-volume",
    generation: "generation-1",
    ownerRoot: AbsolutePath.make("/tmp/scratch-demo"),
    origin: "created" as const,
  },
  labels,
};
export const unavailable = new ProviderUnavailableError({
  providerId: "other",
  operation: "test",
  message: "offline",
  remediation: "Install or start the `other` provider and confirm it can perform `test`.",
});

export const fixture = (overrides: Partial<RuntimeProviderShape> = {}) => {
  const id = overrides.id ?? "other";
  const services = [
    { ...service, providerId: ProviderId.make(id), containerId: `${id}-container-1` },
    { ...service, providerId: ProviderId.make(id), containerId: `${id}-container-2` },
  ];
  const observedVolume = {
    ...volume,
    ref: { ...volume.ref, store: `${id}-data` },
    identity: {
      ...volume.identity,
      nativeName: `${id}-data`,
      coordinationKey: JSON.stringify([`endpoint:${id}`, `${id}-data`]),
      generation: `${id}-generation`,
    },
  };
  const removedServices: unknown[] = [];
  const removedVolumes: unknown[] = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id,
    setup: () => Effect.die("scanner must not set up runtimes"),
    list: (filter) => {
      expect(filter).toEqual({ includeScratch: true, includeUnplanned: true });
      return Effect.succeed(services);
    },
    listVolumes: (filter) => {
      expect(filter).toEqual({ labels: { "dev.lando.scratch": "TRUE" } });
      return Effect.succeed([observedVolume]);
    },
    bringDownObserved: (observed) =>
      Effect.sync(() => {
        removedServices.push(observed);
        return { service: observed.service, action: "removed" as const };
      }),
    removeVolume: (ref, generation) =>
      Effect.sync(() => {
        removedVolumes.push({ ref, generation });
        return { outcome: "removed" as const };
      }),
    ...overrides,
  };
  return { provider, removedServices, removedVolumes, services, observedVolume };
};

export const runScanner = <A, E>(
  providers: readonly RuntimeProviderShape[],
  use: (scanner: typeof ScratchResourceScanner.Service) => Effect.Effect<A, E | ScratchAppError>,
  options: {
    readonly stateStore?: ReturnType<typeof makeTestStateStore>;
    readonly stateStoreShape?: StateStoreShape;
  } = {},
) => {
  const stateStore = options.stateStore ?? makeTestStateStore();
  return Effect.runPromise(
    Effect.flatMap(ScratchResourceScanner, use).pipe(
      Effect.provide(ScratchResourceScanner.layer),
      Effect.provideService(PathsService, paths),
      Effect.provideService(StateStore, options.stateStoreShape ?? stateStore.service),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed(providers.map((provider) => ProviderId.make(provider.id))),
          select: (target) => {
            const id = typeof target === "string" ? target : target?.provider;
            const provider =
              id === undefined ? providers[0] : providers.find((candidate) => candidate.id === id);
            return provider === undefined ? Effect.fail(unavailable) : Effect.succeed(provider);
          },
        }),
      ),
    ),
  );
};

export const emptyProvider = { ...TestRuntimeProvider, id: "default" };
