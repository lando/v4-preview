import { describe, expect, test } from "bun:test";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import { makeLandoPaths } from "@lando/paths";
import { PluginDescriptorMismatchError, PluginLoadError } from "@lando/sdk/errors";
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
  ManagedFileService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { Cause, type Context, Effect, Layer, Result, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { doctor } from "../../src/cli/commands/doctor.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const fakeProviderId = ProviderId.make("descriptor-fake");
const fakeProvider = {
  ...TestRuntimeProvider,
  id: String(fakeProviderId),
  displayName: "Descriptor Fake Runtime Provider",
};

const manifestWithProvider = (name: string, providerId: ProviderId) =>
  Schema.decodeUnknownSync(PluginManifest)({
    name,
    version: "1.0.0",
    api: 4,
    contributes: { providers: [providerId] },
  });

const notRegistered = (id: string): PluginLoadError =>
  new PluginLoadError({
    message: `not registered in descriptor registry test: ${id}`,
    pluginName: id,
    remediation: "Install or register the plugin, then retry.",
  });

const makeDependencyLayer = (manifests: ReadonlyArray<PluginManifest>) => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });
  const load = Effect.succeed(config);
  const configService: Context.Service.Shape<typeof ConfigService> = ConfigService.of({
    load,
    get: (key) => Effect.map(load, (loadedConfig) => loadedConfig[key]),
  });
  const pluginRegistry: Context.Service.Shape<typeof PluginRegistry> = PluginRegistry.of({
    list: Effect.succeed(manifests),
    load: (name) => Effect.fail(notRegistered(name)),
    loadServiceType: (id) => Effect.fail(notRegistered(id)),
    loadServiceFeature: (id) => Effect.fail(notRegistered(id)),
    loadAppFeature: (id) => Effect.fail(notRegistered(id)),
  });
  const downloader = Effect.runSync(makeTestDownloader());
  const managedFiles = Effect.runSync(makeTestManagedFileStore());
  const stateStore = makeTestStateStore();

  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
  );
  return Layer.mergeAll(
    Layer.succeed(
      AppPlanSanitizer,
      AppPlanSanitizer.of({ sanitizeForPersistence: (plan) => appliedPlanRecord(plan) }),
    ),
    Layer.succeed(ConfigService, configService),
    Layer.succeed(Downloader, Downloader.of(downloader.service)),
    Layer.succeed(HttpClient.HttpClient, httpClient),
    Layer.succeed(
      ContainerHelperAssets,
      ContainerHelperAssets.of({
        locate: () => Effect.die("unused helper"),
        resolve: () => Effect.die("unused helper"),
      }),
    ),
    Layer.succeed(ManagedFileService, managedFiles.service),
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/descriptor-registry-test" })),
    Layer.succeed(PluginRegistry, pluginRegistry),
    Layer.succeed(StateStore, stateStore.service),
  );
};

const planFor = (provider: ProviderId): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("descriptor-registry-test"),
    name: "Descriptor Registry Test",
    slug: "descriptor-registry-test",
    root: AbsolutePath.make("/tmp/descriptor-registry-test/app"),
    provider,
    services: {},
  });

const selectExit = (modules: ReadonlyArray<LandoPluginModule>, manifests: ReadonlyArray<PluginManifest>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      return yield* registry.select(planFor(fakeProviderId)).pipe(Effect.exit);
    }).pipe(
      Effect.provide(
        makeRuntimeProviderRegistry(modules, ownerOnlyFileAccess).pipe(
          Layer.provide(makeDependencyLayer(manifests)),
        ),
      ),
    ),
  );

const selectEither = (modules: ReadonlyArray<LandoPluginModule>, manifests: ReadonlyArray<PluginManifest>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      return yield* registry.select(planFor(fakeProviderId)).pipe(Effect.result);
    }).pipe(
      Effect.provide(
        makeRuntimeProviderRegistry(modules, ownerOnlyFileAccess).pipe(
          Layer.provide(makeDependencyLayer(manifests)),
        ),
      ),
    ),
  );

describe("RuntimeProviderRegistry descriptor lookup", () => {
  test("dies with PluginDescriptorMismatchError when a manifest provider has no descriptor", async () => {
    // Given: an installed plugin manifest whose module omits the declared provider descriptor.
    const manifest = manifestWithProvider("@example/missing-provider-descriptor", fakeProviderId);
    const module: LandoPluginModule = { name: manifest.name, manifest };

    // When: the declared provider is selected.
    const exit = await selectExit([module], [manifest]);

    // Then: the packaging invariant violation is a defect carrying the tagged mismatch error.
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const defect = Result.getSuccess(Cause.findDefect(exit.cause));
      expect(defect._tag).toBe("Some");
      if (defect._tag === "Some" && defect.value instanceof PluginDescriptorMismatchError) {
        expect(defect.value._tag).toBe("PluginDescriptorMismatchError");
        expect(defect.value.remediation.length).toBeGreaterThan(0);
      } else {
        throw new Error("expected a PluginDescriptorMismatchError defect");
      }
    }
  });

  const manifest = manifestWithProvider("@example/fake-runtime-provider", fakeProviderId);
  const module: LandoPluginModule = {
    name: manifest.name,
    manifest,
    runtimeProviders: new Map([
      [
        fakeProviderId,
        {
          id: fakeProviderId,
          appliedPlans: () => Effect.succeed([]),
          appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
          readAppliedPlanStrict: () => Effect.succeed(undefined),
          make: () => Effect.succeed(fakeProvider),
        },
      ],
    ]),
  };

  test("doctor can probe a contributed provider by id without an app plan", async () => {
    const registry = makeRuntimeProviderRegistry([module], ownerOnlyFileAccess).pipe(
      Layer.provideMerge(makeDependencyLayer([manifest])),
    );
    const report = await Effect.runPromise(
      doctor({ flagProviderId: fakeProviderId, env: {} }, [module]).pipe(Effect.provide(registry)),
    );
    expect(report.provider).toMatchObject({ id: fakeProviderId, name: fakeProvider.displayName });
  });

  test("selects a runtime provider contributed by an injected fake module", async () => {
    // When: the contributed provider is selected through the registry.
    const result = await selectEither([module], [manifest]);

    // Then: the descriptor factory's provider is returned behind the registry's redaction adapters.
    expect(result._tag).toBe("Success");
    if (result._tag === "Success") {
      const selected = result.success;
      expect(selected.apply).not.toBe(fakeProvider.apply);
      expect({
        id: selected.id,
        displayName: selected.displayName,
        version: selected.version,
        platform: selected.platform,
        capabilities: selected.capabilities,
      }).toEqual({
        id: fakeProvider.id,
        displayName: fakeProvider.displayName,
        version: fakeProvider.version,
        platform: fakeProvider.platform,
        capabilities: fakeProvider.capabilities,
      });
      expect(Object.keys(selected).sort()).toEqual(Object.keys(fakeProvider).sort());
      expect(await Effect.runPromise(selected.getVersions)).toEqual(
        await Effect.runPromise(fakeProvider.getVersions),
      );
    }
  });
});
