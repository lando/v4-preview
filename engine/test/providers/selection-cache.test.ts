import { expect, test } from "bun:test";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { makeLandoPaths } from "@lando/paths";
import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { PluginLoadError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  PluginManifest,
  ProviderId,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  HostEnvironment,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  ProcessRunner,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import { makeRuntimeProviderRegistry } from "../../src/providers/registry.ts";
import { PROVIDER_REUSE_WINDOW, withProviderSelectionScope } from "../../src/providers/selection-cache.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const providerId = ProviderId.make("podman");

const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("cached-app"),
  name: "cached-app",
  slug: "cached-app",
  root: AbsolutePath.make("/tmp/cached-app"),
  provider: providerId,
  services: {},
});

const makeRegistryLayer = (
  makeProviderImpl: () => Effect.Effect<RuntimeProviderShape, ProviderUnavailableError>,
) => {
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/podman",
    version: "1.0.0",
    api: 4,
    contributes: { providers: ["podman"] },
  });
  const modules: readonly LandoPluginModule[] = [
    {
      name: manifest.name,
      manifest,
      runtimeProviders: new Map([
        [
          providerId,
          {
            id: providerId,
            appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
            readAppliedPlanStrict: () => Effect.succeed(undefined),
            make: () => makeProviderImpl(),
          },
        ],
      ]),
    },
  ];
  const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId: "podman" });
  const load = Effect.succeed(config);
  const unsupported = (name: string) =>
    Effect.fail(
      new PluginLoadError({
        message: "unused",
        pluginName: name,
        remediation: "Install or register the plugin, then retry.",
      }),
    );
  const dependencies = Layer.mergeAll(
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load, get: (key) => Effect.map(load, (value) => value[key]) }),
    ),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed([manifest]),
        load: unsupported,
        loadServiceType: unsupported,
        loadServiceFeature: unsupported,
        loadAppFeature: unsupported,
      }),
    ),
    Layer.succeed(Downloader, Effect.runSync(makeTestDownloader()).service),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null)))),
    ),
    Layer.succeed(
      ContainerHelperAssets,
      ContainerHelperAssets.of({
        locate: () => Effect.die("unused helper"),
        resolve: () => Effect.die("unused helper"),
      }),
    ),
    Layer.succeed(ManagedFileService, Effect.runSync(makeTestManagedFileStore()).service),
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/cached-app" })),
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(
      AppPlanSanitizer,
      AppPlanSanitizer.of({ sanitizeForPersistence: (value) => appliedPlanRecord(value) }),
    ),
  );
  return makeRuntimeProviderRegistry(modules, {
    enforce: async () => undefined,
    verify: async () => undefined,
  }).pipe(Layer.provide(dependencies));
};

test("reuses one provider construction per command scope and re-queries on a new scope", async () => {
  // Given a long-lived registry whose engine changes identity between two commands.
  let makeCount = 0;
  let generation = "gen-1";
  const layer = makeRegistryLayer(() =>
    Effect.sync(() => {
      makeCount += 1;
      return {
        ...TestRuntimeProvider,
        id: "podman",
        engineIdentity: engineIdentityFor(["podman", "host", `/store/${generation}`], "unix:///podman.sock"),
      };
    }),
  );

  // When one command scope selects the provider repeatedly, then the engine restarts, then a second scope selects it.
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const firstRun = yield* withProviderSelectionScope(
        Effect.gen(function* () {
          const a = yield* registry.select(providerId);
          const b = yield* registry.select(plan);
          const c = yield* withProviderSelectionScope(registry.select(providerId));
          return {
            a: a.engineIdentity,
            b: b.engineIdentity,
            c: c.engineIdentity,
            countAfterFirst: makeCount,
          };
        }),
      );
      generation = "gen-2";
      const secondRun = yield* withProviderSelectionScope(
        Effect.gen(function* () {
          const d = yield* registry.select(providerId);
          const e = yield* registry.select(plan);
          return { d: d.engineIdentity, e: e.engineIdentity, countAfterSecond: makeCount };
        }),
      );
      return { firstRun, secondRun };
    }).pipe(Effect.provide(layer)),
  );

  // Then each command scope constructs the provider once and the second scope observes the new engine identity.
  expect(result.firstRun.countAfterFirst).toBe(1);
  expect(result.firstRun.a).toEqual(result.firstRun.b);
  expect(result.firstRun.b).toEqual(result.firstRun.c);
  expect(result.secondRun.countAfterSecond).toBe(2);
  expect(result.secondRun.d?.fingerprint).not.toBe(result.firstRun.a?.fingerprint);
  expect(result.secondRun.d).toEqual(result.secondRun.e);
});

test("never caches selection failures or offline providers without engineIdentity", async () => {
  // Given an engine that first fails, then returns an offline fallback without engineIdentity, then comes online.
  let step = 0;
  const layer = makeRegistryLayer(() =>
    Effect.suspend(() => {
      step += 1;
      if (step === 1) {
        return Effect.fail(
          new ProviderUnavailableError({
            providerId: "podman",
            operation: "capabilities",
            message: "engine offline",
            remediation: "Start the engine.",
          }),
        );
      }
      if (step === 2) {
        return Effect.succeed({ ...TestRuntimeProvider, id: "podman" });
      }
      return Effect.succeed({
        ...TestRuntimeProvider,
        id: "podman",
        engineIdentity: engineIdentityFor(["podman", "host", "/store/online"], "unix:///podman.sock"),
      });
    }),
  );

  // When a single command scope selects across all three transitions and once more after coming online.
  const outcome = await Effect.runPromise(
    withProviderSelectionScope(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const failed = yield* Effect.result(registry.select(providerId));
        const offline = yield* registry.select(providerId);
        const online = yield* registry.select(providerId);
        const cached = yield* registry.select(providerId);
        return { failed, offline, online, cached, calls: step };
      }),
    ).pipe(Effect.provide(layer)),
  );

  // Then neither the failure nor the identity-less fallback was cached, and the online provider was reused.
  expect(outcome.failed._tag).toBe("Failure");
  expect(outcome.offline.engineIdentity).toBeUndefined();
  expect(outcome.online.engineIdentity).toBeDefined();
  expect(outcome.cached.engineIdentity).toEqual(outcome.online.engineIdentity);
  expect(outcome.calls).toBe(3);
});

test("rebuilds the provider after setup and for another host environment", async () => {
  // Given a provider whose engine identity changes after setup.
  let makeCount = 0;
  let generation = "before";
  const layer = makeRegistryLayer(() =>
    Effect.sync(() => {
      makeCount += 1;
      return {
        ...TestRuntimeProvider,
        id: "podman",
        engineIdentity: engineIdentityFor(["podman", "host", `/store/${generation}`], "unix:///podman.sock"),
        setup: () =>
          Effect.sync(() => {
            generation = "after-setup";
          }),
      };
    }),
  );

  // When setup and a fiber-local HostEnvironment override run inside one command scope.
  const outcome = await Effect.runPromise(
    withProviderSelectionScope(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const initial = yield* registry.select(providerId);
        yield* Effect.scoped(initial.setup({ force: false }));
        const afterSetup = yield* registry.select(providerId);
        const beforeOverride = makeCount;
        yield* registry
          .select(providerId)
          .pipe(Effect.provideService(HostEnvironment, { LANDO_TEST_PODMAN_SOCKET: "/other.sock" }));
        return {
          initial: initial.engineIdentity?.fingerprint,
          afterSetup: afterSetup.engineIdentity?.fingerprint,
          beforeOverride,
          afterOverride: makeCount,
        };
      }),
    ).pipe(Effect.provide(layer)),
  );

  // Then each forced a fresh construction.
  expect(outcome.afterSetup).not.toBe(outcome.initial);
  expect(outcome.beforeOverride).toBe(2);
  expect(outcome.afterOverride).toBe(3);
});

test("never reuses a provider that manages its own runtime", async () => {
  // Given a provider whose ensureReady may replace the runtime it was built from.
  let makeCount = 0;
  const layer = makeRegistryLayer(() =>
    Effect.sync(() => {
      makeCount += 1;
      return {
        ...TestRuntimeProvider,
        id: "podman",
        engineIdentity: engineIdentityFor(["podman", "host", "/store"], "unix:///podman.sock"),
        ensureReady: Effect.void,
      };
    }),
  );

  // When one command scope selects it twice.
  await Effect.runPromise(
    withProviderSelectionScope(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        yield* registry.select(providerId);
        yield* registry.select(providerId);
      }),
    ).pipe(Effect.provide(layer)),
  );

  // Then each selection built it again.
  expect(makeCount).toBe(2);
});

test("sees an engine replaced while a command waits", async () => {
  // Given an engine that another one replaces behind the same socket.
  let generation = "gen-1";
  const layer = makeRegistryLayer(() =>
    Effect.sync(() => ({
      ...TestRuntimeProvider,
      id: "podman",
      engineIdentity: engineIdentityFor(["podman", "host", `/store/${generation}`], "unix:///podman.sock"),
    })),
  );

  // When a command selects, waits at a prompt while the engine is replaced, and selects again.
  const outcome = await Effect.runPromise(
    withProviderSelectionScope(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const confirmed = yield* registry.select(providerId);
        generation = "gen-2";
        yield* TestClock.adjust(PROVIDER_REUSE_WINDOW);
        const acted = yield* registry.select(providerId);
        return { confirmed: confirmed.engineIdentity, acted: acted.engineIdentity };
      }),
    ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
  );

  // Then the second selection reports the engine that answers now.
  expect(outcome.confirmed?.fingerprint).toBeDefined();
  expect(outcome.acted?.fingerprint).not.toBe(outcome.confirmed?.fingerprint);
});

test("rebuilds the provider for a caller with its own process runner", async () => {
  // Given a provider that keeps the process runner it was built with.
  let makeCount = 0;
  const layer = makeRegistryLayer(() =>
    Effect.sync(() => {
      makeCount += 1;
      return {
        ...TestRuntimeProvider,
        id: "podman",
        engineIdentity: engineIdentityFor(["podman", "host", "/store"], "unix:///podman.sock"),
      };
    }),
  );
  const runner = ProcessRunner.of({
    run: () => Effect.die("unused"),
    stream: () => Stream.die("unused"),
    streamWithExit: () => Stream.die("unused"),
  });

  // When one command scope selects with and without that runner.
  await Effect.runPromise(
    withProviderSelectionScope(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        yield* registry.select(providerId);
        yield* registry.select(providerId).pipe(Effect.provideService(ProcessRunner, runner));
      }),
    ).pipe(Effect.provide(layer)),
  );

  // Then each selection built its own.
  expect(makeCount).toBe(2);
});
