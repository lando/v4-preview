import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLIED_STATE_VERSION, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { makeLandoPaths } from "@lando/paths";
import { PluginLoadError } from "@lando/sdk/errors";
import type { LandoPluginModule, PluginStateStore } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  PluginManifest,
  ProviderId,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  AppPlanner,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  GlobalAppService,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { globalCreateProviderId, globalObserveProviderId } from "../../src/global-app/placement.ts";
import { makeRuntimeProviderRegistry } from "../../src/providers/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";

const access = { enforce: async () => undefined, verify: async () => undefined };
const providerIds = ["lando", "docker"] as const;
type TestProvider = (typeof providerIds)[number];
const pluginName = (provider: TestProvider) => `@test/provider-${provider}`;
const appliedStores = {
  lando: makeAppliedPlanStore({ providerId: "lando", layout: "per-app" }),
  docker: makeAppliedPlanStore({ providerId: "docker", layout: "per-app" }),
};

const scratchRoots: string[] = [];
afterEach(async () => {
  await Promise.all(scratchRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const appPlan = (id: string, root: AbsolutePath, provider: TestProvider): AppPlan => ({
  id: AppId.make(id),
  name: id,
  slug: id,
  root,
  identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
  provider: ProviderId.make(provider),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  extensions: {},
  metadata: { resolvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"), source: "test", runtime: 4 },
});

type GlobalRecord = { readonly provider: TestProvider; readonly kind: "plan" | "damaged" | "newer" };

interface Host {
  /** Where, if anywhere, the global app's record sits and in what condition. */
  readonly global?: GlobalRecord;
  /** Providers whose ownership records place the global app at the global root. */
  readonly owners?: readonly TestProvider[];
}

/**
 * A host with installed lando and docker providers backed by the real per-app applied-state store,
 * unrelated user apps on both, and one damaged unrelated record. Records every applied-state open.
 */
const hostFixture = async ({ global, owners = [] }: Host) => {
  const userDataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-global-placement-reads-")));
  scratchRoots.push(userDataRoot);
  const paths = makeLandoPaths({ userDataRoot });
  const store = makeStateStore({ privateFileAccess: access, roots: paths.roots });
  const globalRoot = AbsolutePath.make(join(userDataRoot, "global"));
  const pluginState = (provider: TestProvider) =>
    makePluginStateStore(store, AbsolutePath.make(paths.pluginStateDir(pluginName(provider))), access);
  const appliedDir = (provider: TestProvider) =>
    join(paths.pluginStateDir(pluginName(provider)), "applied-plans");

  const seeded: ReadonlyArray<readonly [TestProvider, AppPlan]> = [
    ["lando", appPlan("shop", AbsolutePath.make("/srv/shop"), "lando")],
    ["lando", appPlan("blog", AbsolutePath.make("/srv/blog"), "lando")],
    ["docker", appPlan("docs", AbsolutePath.make("/srv/docs"), "docker")],
    ...(global?.kind === "plan"
      ? [[global.provider, appPlan("global", globalRoot, global.provider)] as const]
      : []),
  ];
  for (const [provider, plan] of seeded)
    await Effect.runPromise(appliedStores[provider].persistAppliedPlan(pluginState(provider), plan));
  await mkdir(appliedDir("docker"), { recursive: true });
  await writeFile(join(appliedDir("docker"), "broken.json"), "{ not json");
  if (global !== undefined && global.kind !== "plan")
    await writeFile(
      join(appliedDir(global.provider), "global.json"),
      global.kind === "damaged"
        ? "{ not json"
        : JSON.stringify({ version: APPLIED_STATE_VERSION + 1, writtenBy: "lando/9.9.9", data: {} }),
    );

  const opens: string[] = [];
  const recording = (provider: TestProvider, state: PluginStateStore): PluginStateStore => ({
    ...state,
    open: (spec) => {
      opens.push(`${provider}:${spec.namespace ?? ""}/${spec.key}`);
      return state.open(spec);
    },
  });
  const moduleFor = (provider: TestProvider): LandoPluginModule => {
    const id = ProviderId.make(provider);
    const manifest = Schema.decodeUnknownSync(PluginManifest)({
      name: pluginName(provider),
      version: "1.0.0",
      api: 4,
      contributes: { providers: [provider] },
    });
    const applied = appliedStores[provider];
    return {
      name: manifest.name,
      manifest,
      runtimeProviders: new Map([
        [
          id,
          {
            id,
            appliedStateInventory: (ctx, scope) =>
              Effect.flatMap(PathsService, (current) =>
                applied.listAppliedPlans(
                  recording(provider, ctx.stateStore),
                  current.pluginStateDir(manifest.name),
                  scope,
                ),
              ),
            readAppliedPlanStrict: (ctx, appId) =>
              applied.loadAppliedPlanStrict(recording(provider, ctx.stateStore), appId),
            resourceOwnership: (_ctx, root) =>
              Effect.succeed(
                owners.includes(provider) && root === globalRoot
                  ? {
                      appRoot: root,
                      ownerKey: appIdentityKey("owner", root),
                      providerId: id,
                      appIds: [AppId.make("global")],
                    }
                  : undefined,
              ),
            make: () => Effect.die("placement must not construct a runtime"),
          },
        ],
      ]),
    };
  };

  const modules = providerIds.map(moduleFor);
  const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId: "docker" });
  const unsupported = (name: string) =>
    Effect.fail(new PluginLoadError({ message: "unused", pluginName: name, remediation: "Unused." }));
  const dependencies = Layer.mergeAll(
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
    ),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed(modules.map((module) => module.manifest)),
        load: unsupported,
        loadServiceType: unsupported,
        loadServiceFeature: unsupported,
        loadAppFeature: unsupported,
        declaredProviderCapabilities: () => TestRuntimeProvider.capabilities,
      }),
    ),
    Layer.succeed(Downloader, Effect.runSync(makeTestDownloader()).service),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null)))),
    ),
    Layer.succeed(ContainerHelperAssets, ContainerHelperAssets.of({ resolve: () => Effect.die("unused") })),
    Layer.succeed(ManagedFileService, Effect.runSync(makeTestManagedFileStore()).service),
    Layer.succeed(PathsService, paths),
    Layer.succeed(StateStore, store),
    Layer.succeed(AppPlanSanitizer, AppPlanSanitizer.of({ sanitizeForPersistence: (value) => value })),
    BunFileSystem.layer,
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.die("placement must not plan") })),
    Layer.succeed(
      GlobalAppService,
      GlobalAppService.of({
        id: "global",
        providerId: Effect.die("placement must resolve through the registry"),
        root: Effect.succeed(globalRoot),
        paths: Effect.succeed({
          root: globalRoot,
          distLandofile: AbsolutePath.make(`${globalRoot}/.lando.dist.yml`),
          userLandofile: AbsolutePath.make(`${globalRoot}/.lando.yml`),
        }),
        ensureRoot: Effect.void,
        ensureRunning: () => Effect.succeed([]),
        ensureUserLandofile: Effect.succeed({
          path: AbsolutePath.make(`${globalRoot}/.lando.yml`),
          created: false,
        }),
        regenerateDist: () => Effect.die("placement must not materialize desired state"),
      }),
    ),
  );
  const layer = makeRuntimeProviderRegistry(modules, access).pipe(Layer.provideMerge(dependencies));
  return { layer, opens };
};

/** Each provider reads only the global app's record; no other app's record is opened. */
const globalReadsOnly = providerIds.map((provider) => `${provider}:applied-plans/global.json`);

const place = (mode: "observe" | "create", layer: Awaited<ReturnType<typeof hostFixture>>["layer"]) => {
  switch (mode) {
    case "observe":
      return Effect.runPromise(globalObserveProviderId.pipe(Effect.provide(layer), Effect.result));
    case "create":
      return Effect.runPromise(globalCreateProviderId().pipe(Effect.provide(layer), Effect.result));
    default:
      return mode satisfies never;
  }
};

test.each([
  ["observe", "lando"],
  ["create", "lando"],
] as const)("%s finds the global app on non-default %s without reading other apps", async (mode, holder) => {
  // Given
  const host = await hostFixture({ global: { provider: holder, kind: "plan" } });
  // When
  const result = await place(mode, host.layer);
  // Then
  expect(result).toMatchObject(
    mode === "observe"
      ? { _tag: "Success", success: holder }
      : {
          _tag: "Failure",
          failure: { _tag: "AppPlacementError", desiredProviderId: "docker", realizedProviderId: holder },
        },
  );
  expect(host.opens.toSorted()).toEqual(globalReadsOnly.toSorted());
});

test.each(["observe", "create"] as const)(
  "%s follows the host provider when no provider holds a global record",
  async (mode) => {
    // Given
    const host = await hostFixture({});
    // When
    const result = await place(mode, host.layer);
    // Then
    expect(result).toMatchObject({ _tag: "Success", success: "docker" });
    expect(host.opens.toSorted()).toEqual(globalReadsOnly.toSorted());
  },
);

test.each([
  ["damaged", "ProviderUnavailableError", { operation: "applied-state.read" }],
  [
    "newer",
    "AppliedStateVersionError",
    { operation: "applied-state.read", storedVersion: APPLIED_STATE_VERSION + 1 },
  ],
] as const)("creation refuses a %s global record its provider owns", async (kind, tag, fields) => {
  // Given
  const host = await hostFixture({ global: { provider: "lando", kind }, owners: ["lando"] });
  // When
  const error = await Effect.runPromise(
    globalCreateProviderId().pipe(Effect.provide(host.layer), Effect.flip),
  );
  // Then
  expect(error).toMatchObject({
    _tag: "GlobalAppError",
    cause: { _tag: tag, providerId: "lando", ...fields },
  });
  expect(host.opens.filter((open) => !globalReadsOnly.includes(open))).toEqual([]);
});

test.each([
  ["observation of an owned record", "observe", ["lando"]],
  ["creation without ownership evidence", "create", []],
] as const)("%s passes over a damaged global record", async (_case, mode, owners) => {
  // Given
  const host = await hostFixture({ global: { provider: "lando", kind: "damaged" }, owners });
  // When
  const result = await place(mode, host.layer);
  // Then
  expect(result).toMatchObject({ _tag: "Success", success: "docker" });
  expect(host.opens.toSorted()).toEqual(globalReadsOnly.toSorted());
});
