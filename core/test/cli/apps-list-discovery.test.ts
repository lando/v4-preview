import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLIED_STATE_VERSION, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SCRATCH_LABEL,
  SERVICE_LABEL,
  STORE_LABEL,
  VOLUME_INSTANCE_LABEL,
  VOLUME_OWNER_LABEL,
} from "@lando/container-runtime/labels";
import { observeHostInventory } from "@lando/engine/operations/host-inventory";
import {
  type AppsListEntry,
  mergeAppsListEntries,
  projectInventoryEntries,
} from "@lando/engine/operations/list-apps-entries";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeLandoPaths } from "@lando/paths";
import { plugin as dockerPlugin } from "@lando/provider-docker";
import { plugin as landoPlugin } from "@lando/provider-lando";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  GlobalConfig,
  LANDO_DATA_ROOT_LABEL,
  PluginManifest,
  PluginName,
  ProviderId,
  ServiceName,
  type VolumeInfo,
  appliedPlanRecord,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import type { ProviderRuntimeSnapshot, RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  HostEnvironment,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { type Context, DateTime, Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { listSpec } from "../../src/cli/command-specs/apps.ts";
import { listServices, listServicesWithPrune, renderAppsListResult } from "../../src/cli/commands/list.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const socketTmp = process.platform === "win32" ? tmpdir() : "/tmp";

const config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });

const fakeConfigService = () =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed(config),
      get: (key) => Effect.succeed(config[key]),
    }),
  );

const makeServicePlan = (name: string, provider: string) => ({
  name,
  type: "lando.app",
  provider,
  artifact: { kind: "ref", ref: "nginx:alpine" },
  environment: {},
  processUser: { source: "image" as const },
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list-discovery.test", runtime: 4 },
  extensions: {},
});

const makePlan = (
  id: string,
  name: string,
  root: string,
  services: ReadonlyArray<string>,
  provider = "lando",
  extensions: Record<string, unknown> = {},
): AppliedAppPlan =>
  ({
    id: AppId.make(id),
    name,
    slug: id,
    root: AbsolutePath.make(root),
    provider: ProviderId.make(provider),
    services: Object.fromEntries(services.map((service) => [service, makeServicePlan(service, provider)])),
    routes: [],
    stores: [],
    fileSync: [],
    metadata: {
      resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
      source: "apps-list-discovery.test",
      runtime: 4,
    },
    extensions,
  }) as unknown as AppliedAppPlan;

const stateEnvelope = (
  id: string,
  name: string,
  root: string,
  services: ReadonlyArray<string>,
  provider = "lando",
  extensions: Record<string, unknown> = {},
) => ({
  version: APPLIED_STATE_VERSION,
  data: makePlan(id, name, root, services, provider, extensions),
});

const legacyEnvelope = (
  id: string,
  root: string,
  provider = "lando",
  services: Record<string, unknown> = {},
) => ({
  version: 1,
  providerId: provider,
  plan: { id, name: id, root, provider, services },
});

const serviceInfo = (
  app: string,
  service: string,
  options: {
    readonly providerId?: string;
    readonly appRoot?: string;
    readonly dataRoot?: string;
    readonly containerId?: string;
    readonly status?: ServiceRuntimeInfo["status"];
    readonly scratch?: boolean;
    readonly labels?: Record<string, string>;
  } = {},
): ServiceRuntimeInfo => ({
  app: AppId.make(app),
  ...(options.appRoot === undefined ? {} : { appRoot: AbsolutePath.make(options.appRoot) }),
  service: ServiceName.make(service),
  providerId: ProviderId.make(options.providerId ?? "lando"),
  containerId: options.containerId ?? `${app}-${service}`,
  nativeName: landoServiceContainerName(app, service),
  status: options.status ?? "running",
  labels: {
    [APP_LABEL]: app,
    [SERVICE_LABEL]: service,
    ...(options.providerId === undefined ? {} : { [PROVIDER_LABEL]: options.providerId }),
    ...(options.appRoot === undefined ? {} : { [APP_ROOT_LABEL]: options.appRoot }),
    ...(options.dataRoot === undefined ? {} : { [LANDO_DATA_ROOT_LABEL]: options.dataRoot }),
    ...(options.scratch === true ? { [SCRATCH_LABEL]: "TRUE" } : {}),
    ...options.labels,
  },
  publications: { status: "unknown" },
});

const withTempRoot = async <T>(
  run: (root: string, canonicalRoot: string) => Promise<T>,
  baseDir: string = tmpdir(),
): Promise<T> => {
  const root = await mkdtemp(join(baseDir, "ld-"));
  const canonicalRoot = await realpath(root);
  try {
    return await run(root, canonicalRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

type ResourceOwnershipFn = Context.Service.Shape<typeof RuntimeProviderRegistry>["resourceOwnership"];

const listProviderInventory = (
  id: string,
  store: ReturnType<typeof makePluginStateStore>,
  stateDir: string,
) => {
  const providerId = id === "docker" ? "docker" : id === "podman" ? "podman" : "lando";
  return providerId === "podman"
    ? makeAppliedPlanStore({ providerId: "podman", layout: "record" }).listAppliedPlans(store)
    : makeAppliedPlanStore({ providerId, layout: "per-app" }).listAppliedPlans(store, stateDir);
};

const makeRegistry = (
  userDataRoot: string,
  options: {
    readonly providers?: ReadonlyArray<string>;
    readonly snapshots?:
      | ReadonlyArray<ProviderRuntimeSnapshot>
      | ((providerId: ProviderId) => ProviderRuntimeSnapshot | undefined);
    readonly resourceOwnership?: ResourceOwnershipFn;
  } = {},
) => {
  const paths = makeLandoPaths({ userDataRoot });
  const stateStore = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
  const providerIds = (options.providers ?? ["lando", "docker", "podman"]).map((id) => ProviderId.make(id));
  const pluginIdFor = (id: ProviderId): string => {
    const raw = String(id);
    return raw === "lando" || raw === "docker" || raw === "podman" ? `@lando/provider-${raw}` : raw;
  };
  return makeTestRuntimeProviderRegistry({
    list: Effect.succeed(providerIds),
    appliedStateInventory: (id) => {
      const pluginId = pluginIdFor(id);
      const pluginStore = makePluginStateStore(
        stateStore,
        AbsolutePath.make(paths.pluginStateDir(pluginId)),
        ownerOnlyFileAccess,
      );
      return listProviderInventory(String(id), pluginStore, paths.pluginStateDir(pluginId));
    },
    pruneAppliedPlan: (id, target) => {
      const pluginId = pluginIdFor(id);
      const pluginStore = makePluginStateStore(
        stateStore,
        AbsolutePath.make(paths.pluginStateDir(pluginId)),
        ownerOnlyFileAccess,
      );
      const providerKey = id === "docker" ? "docker" : id === "podman" ? "podman" : "lando";
      return providerKey === "podman"
        ? makeAppliedPlanStore({ providerId: "podman", layout: "record" }).pruneAppliedPlan(
            pluginStore,
            target,
          )
        : makeAppliedPlanStore({ providerId: providerKey, layout: "per-app" }).pruneAppliedPlan(
            pluginStore,
            target,
          );
    },
    ...(options.resourceOwnership === undefined ? {} : { resourceOwnership: options.resourceOwnership }),
    observeRuntime: Effect.sync(() => {
      const snapshotsOption = options.snapshots;
      if (typeof snapshotsOption === "function") {
        return providerIds.flatMap((id) => {
          const snap = snapshotsOption(id);
          return snap === undefined ? [] : [snap];
        });
      }
      if (snapshotsOption !== undefined) return snapshotsOption;
      return providerIds.map((id) => ({
        providerId: id,
        runtimeObservation: { state: "unobserved" },
        appliedPlans: [],
        services: [],
        volumes: [],
      }));
    }),
  });
};

const runList = (
  userDataRoot: string,
  options: {
    readonly userCacheRoot?: string;
    readonly providers?: ReadonlyArray<string>;
    readonly snapshots?:
      | ReadonlyArray<ProviderRuntimeSnapshot>
      | ((providerId: ProviderId) => ProviderRuntimeSnapshot | undefined);
    readonly resourceOwnership?: ResourceOwnershipFn;
    readonly path?: string;
    readonly prune?: boolean;
    readonly pruneLimit?: number;
    readonly includeScratch?: boolean;
  } = {},
) => {
  const registry = makeRegistry(userDataRoot, options);
  return Effect.runPromise(
    (options.prune === true ? listServicesWithPrune : listServices)({
      userDataRoot,
      userCacheRoot: options.userCacheRoot ?? userDataRoot,
      ...(options.path === undefined ? {} : { path: options.path }),
      ...(options.pruneLimit === undefined ? {} : { pruneLimit: options.pruneLimit }),
      ...(options.includeScratch === true ? { includeScratch: true } : {}),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          fakeConfigService(),
          Layer.succeed(RuntimeProviderRegistry, registry),
          Layer.succeed(
            PathsService,
            makeLandoPaths({
              userConfRoot: userDataRoot,
              userCacheRoot: options.userCacheRoot ?? userDataRoot,
              userDataRoot,
              systemPluginRoot: userDataRoot,
            }),
          ),
          PrivateFileAccessService.layer,
          Layer.succeed(StateStore, makeStateStore({ privateFileAccess: ownerOnlyFileAccess })),
          BunFileSystem.layer,
        ),
      ),
    ),
  );
};

const makePluginRegistryLayer = (
  modules: ReadonlyArray<LandoPluginModule>,
  userDataRoot: string,
  env: Readonly<Record<string, string | undefined>> = {},
) => {
  const paths = makeLandoPaths({ platform: "linux", userDataRoot, env });
  const manifests = modules.map((mod) => mod.manifest);
  const downloader = Effect.runSync(makeTestDownloader());
  const managedFiles = Effect.runSync(makeTestManagedFileStore());
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
  );
  const stateStore = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
  return makeRuntimeProviderRegistry(modules, ownerOnlyFileAccess).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          AppPlanSanitizer,
          AppPlanSanitizer.of({ sanitizeForPersistence: (plan) => appliedPlanRecord(plan) }),
        ),
        fakeConfigService(),
        Layer.succeed(Downloader, Downloader.of(downloader.service)),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(
          ContainerHelperAssets,
          ContainerHelperAssets.of({
            locate: () => Effect.die("unused helper"),
            resolve: () => Effect.die("unused helper"),
          }),
        ),
        Layer.succeed(HostEnvironment, env),
        Layer.succeed(ManagedFileService, managedFiles.service),
        Layer.succeed(PathsService, paths),
        Layer.succeed(
          PluginRegistry,
          PluginRegistry.of({
            list: Effect.succeed(manifests),
            load: (name) => {
              const found = manifests.find((m) => m.name === name);
              return found === undefined ? Effect.die(`missing ${name}`) : Effect.succeed(found);
            },
            loadServiceType: () => Effect.die("unused"),
            loadServiceFeature: () => Effect.die("unused"),
            loadAppFeature: () => Effect.die("unused"),
          }),
        ),
        Layer.succeed(StateStore, stateStore),
        PrivateFileAccessService.layer,
        BunFileSystem.layer,
      ),
    ),
  );
};

describe("projectInventoryEntries", () => {
  test("groups running services by app and includes the global app", () => {
    const projected = projectInventoryEntries({
      appliedPlans: [],
      snapshots: [
        {
          providerId: ProviderId.make("lando"),
          runtimeObservation: { state: "running" },
          appliedPlans: [],
          volumes: [],
          services: [
            serviceInfo("drupal-cms", "appserver", { providerId: "lando" }),
            serviceInfo("drupal-cms", "database", { providerId: "lando" }),
            serviceInfo("global", "traefik", { providerId: "lando" }),
            serviceInfo("global", "mailpit", { providerId: "lando" }),
            serviceInfo("scratchy", "web", { providerId: "lando", scratch: true }),
          ],
        },
      ],
    });
    expect(projected.running.map((app) => app.appId).sort()).toEqual(["drupal-cms", "global", "scratchy"]);
    expect(projected.running.find((app) => app.appId === "drupal-cms")).toMatchObject({
      providerId: "lando",
      services: ["appserver", "database"],
      appRoot: "",
    });
    expect(projected.running.find((app) => app.appId === "global")).toMatchObject({
      appRoot: "",
      services: ["mailpit", "traefik"],
    });
    expect(projected.running.find((app) => app.appId === "scratchy")).toMatchObject({ scratch: true });
  });

  test("marks persisted scratch plans so host list hides them by default", () => {
    const projected = projectInventoryEntries({
      snapshots: [],
      appliedPlans: [
        makePlan(
          "scratch-demo-123456",
          "scratch-demo-123456",
          "/tmp/scratch-demo-123456/root",
          ["app"],
          "lando",
          {
            "@lando/core/scratch": { id: "scratch-demo-123456" },
          },
        ),
      ],
    });
    expect(projected.persisted).toMatchObject([{ appId: "scratch-demo-123456", scratch: true }]);
  });

  test("includes scratch-labeled apps only when includeScratch is set", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const snapshots: ProviderRuntimeSnapshot[] = [
        {
          providerId: ProviderId.make("lando"),
          runtimeObservation: { state: "running" },
          appliedPlans: [],
          volumes: [],
          services: [
            serviceInfo("regular", "web", { providerId: "lando", dataRoot: canonicalRoot }),
            serviceInfo("scratch-demo-123456", "app", {
              providerId: "lando",
              dataRoot: canonicalRoot,
              scratch: true,
              labels: { "dev.lando.scratch-id": "scratch-demo-123456" },
            }),
          ],
        },
      ];
      expect(
        (await runList(userDataRoot, { providers: ["lando"], snapshots })).apps.map((a) => a.appId),
      ).toEqual(["regular"]);
      expect(
        (await runList(userDataRoot, { providers: ["lando"], snapshots, includeScratch: true })).apps.map(
          (a) => a.appId,
        ),
      ).toEqual(["regular", "scratch-demo-123456"]);
    });
  });

  test("skips stopped leftovers from running rows while recording ownedResources", () => {
    const projected = projectInventoryEntries({
      appliedPlans: [],
      snapshots: [
        {
          providerId: ProviderId.make("lando"),
          runtimeObservation: { state: "running" },
          appliedPlans: [],
          services: [
            serviceInfo("live", "web", { providerId: "lando", status: "running" }),
            serviceInfo("dead", "web", { providerId: "lando", status: "exited" }),
          ],
          volumes: [
            {
              ref: { app: AppId.make("vol-app"), store: "data" },
              identity: {
                coordinationKey: "coord-vol-app",
                nativeName: "vol_data",
                generation: "11111111-1111-4111-8111-111111111111",
                ownerRoot: AbsolutePath.make("/vols/app"),
                origin: "created",
              },
              labels: { [APP_LABEL]: "vol-app", [VOLUME_OWNER_LABEL]: "/vols/app" },
            } satisfies VolumeInfo,
          ],
        },
      ],
    });
    expect(projected.running.map((app) => app.appId)).toEqual(["live"]);
    expect(projected.ownedResources).toEqual([
      { providerId: "lando", appId: "live" },
      { providerId: "lando", appId: "dead" },
      { providerId: "lando", appId: "vol-app", appRoot: "/vols/app" },
    ]);
  });
});

describe("mergeAppsListEntries", () => {
  test("keeps a rootless running row separate and merges a cache row at the same root", () => {
    const merged: AppsListEntry[] = mergeAppsListEntries([
      {
        appId: "drupal-cms",
        appName: "drupal-cms",
        providerId: "lando",
        appRoot: "/srv/drupal-cms",
        services: ["appserver"],
      },
      {
        appId: "drupal-cms",
        appName: "drupal-cms",
        providerId: "lando",
        appRoot: "",
        services: ["appserver", "database"],
      },
      {
        appId: "drupal-cms",
        appName: "drupal-cms",
        providerId: "cache",
        appRoot: "/srv/drupal-cms",
        services: ["database"],
      },
    ]);
    expect(merged).toEqual([
      {
        appId: "drupal-cms",
        appName: "drupal-cms",
        providerId: "lando",
        appRoot: "/srv/drupal-cms",
        services: ["appserver", "database"],
      },
      {
        appId: "drupal-cms",
        appName: "drupal-cms",
        providerId: "lando",
        appRoot: "",
        services: ["appserver", "database"],
      },
    ]);
  });

  test("keeps the same id at different roots as separate rows", () => {
    const merged = mergeAppsListEntries([
      {
        appId: "drupal-cms",
        appName: "Drupal CMS",
        providerId: "lando",
        appRoot: "/srv/app",
        services: ["appserver"],
      },
      {
        appId: "drupal-cms",
        appName: "Drupal CMS",
        providerId: "lando",
        appRoot: "/very/long/other/path/to/app",
        services: ["database"],
      },
    ]);
    expect(merged).toEqual([
      {
        appId: "drupal-cms",
        appName: "Drupal CMS",
        providerId: "lando",
        appRoot: "/srv/app",
        services: ["appserver"],
      },
      {
        appId: "drupal-cms",
        appName: "Drupal CMS",
        providerId: "lando",
        appRoot: "/very/long/other/path/to/app",
        services: ["database"],
      },
    ]);
  });
});

describe("apps:list host-wide discovery", () => {
  test("lists plugin applied plans and leftover legacy roots for the same appId separately", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const appliedDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      await mkdir(appliedDir, { recursive: true });
      await writeFile(
        join(appliedDir, "drupal-cms.json"),
        JSON.stringify(stateEnvelope("drupal-cms", "Drupal CMS", "/srv/drupal-cms", ["appserver"], "lando")),
      );
      const legacyDir = join(userDataRoot, "providers", "provider-lando", "apps");
      await mkdir(legacyDir, { recursive: true });
      await writeFile(
        join(legacyDir, "drupal-cms.json"),
        JSON.stringify({
          version: 1,
          providerId: "docker",
          plan: {
            id: "drupal-cms",
            name: "stale-name",
            root: "/very/long/stale/legacy/drupal-cms",
            provider: "docker",
            services: { database: {} },
          },
        }),
      );
      const result = await runList(userDataRoot);
      expect(result.apps).toEqual([
        {
          appId: "drupal-cms",
          appName: "Drupal CMS",
          providerId: "lando",
          appRoot: "/srv/drupal-cms",
          services: ["appserver"],
          status: "unknown",
          stale: true,
        },
        {
          appId: "drupal-cms",
          appName: "stale-name",
          providerId: "docker",
          appRoot: "/very/long/stale/legacy/drupal-cms",
          services: ["database"],
          status: "unknown",
          stale: true,
        },
      ]);
    });
  });

  test("discovers applied apps from plugin state-store files across lando, docker, and podman", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const landoDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      const dockerDir = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
      const podmanRoot = paths.pluginStateDir("@lando/provider-podman");
      await mkdir(landoDir, { recursive: true });
      await mkdir(dockerDir, { recursive: true });
      await mkdir(podmanRoot, { recursive: true });
      await writeFile(
        join(landoDir, "drupal-cms.json"),
        JSON.stringify(
          stateEnvelope("drupal-cms", "drupal-cms", "/srv/drupal-cms", ["appserver", "database"]),
        ),
      );
      await writeFile(
        join(dockerDir, "blog.json"),
        JSON.stringify(stateEnvelope("blog", "blog", "/srv/blog", ["nginx"], "docker")),
      );
      await writeFile(
        join(podmanRoot, "applied-plans.json"),
        JSON.stringify({
          version: APPLIED_STATE_VERSION,
          data: {
            site: stateEnvelope("site", "site", "/srv/site", ["web"], "podman").data,
          },
        }),
      );
      const result = await runList(userDataRoot);
      expect(result.apps).toEqual([
        {
          appId: "blog",
          appName: "blog",
          providerId: "docker",
          appRoot: "/srv/blog",
          services: ["nginx"],
          status: "unknown",
          stale: true,
        },
        {
          appId: "drupal-cms",
          appName: "drupal-cms",
          providerId: "lando",
          appRoot: "/srv/drupal-cms",
          services: ["appserver", "database"],
          status: "unknown",
          stale: true,
        },
        {
          appId: "site",
          appName: "site",
          providerId: "podman",
          appRoot: "/srv/site",
          services: ["web"],
          status: "unknown",
          stale: true,
        },
      ]);
      expect(renderAppsListResult(result)).toContain("drupal-cms");
    });
  });

  test("omits persisted scratch apps unless includeScratch is set", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const appliedDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      await mkdir(appliedDir, { recursive: true });
      await writeFile(
        join(appliedDir, "scratch-demo-123456.json"),
        JSON.stringify(
          stateEnvelope("scratch-demo-123456", "scratch-demo-123456", "/srv/scratch-demo", ["app"], "lando", {
            "@lando/core/scratch": { id: "scratch-demo-123456" },
          }),
        ),
      );
      const hidden = await runList(userDataRoot, { providers: ["lando"] });
      expect(hidden.apps.map((app) => app.appId)).toEqual([]);
      const shown = await runList(userDataRoot, { providers: ["lando"], includeScratch: true });
      expect(shown.apps.map((app) => app.appId)).toEqual(["scratch-demo-123456"]);
    });
  });

  test("does not report a prune receipt unless the mutating prune path ran", async () => {
    await withTempRoot(async (userDataRoot) => {
      const registry = makeRegistry(userDataRoot, {
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [],
            volumes: [],
          },
        ],
      });
      const result = await Effect.runPromise(
        listServices({
          userDataRoot,
          userCacheRoot: userDataRoot,
          prune: true,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(fakeConfigService(), Layer.succeed(RuntimeProviderRegistry, registry)),
          ),
        ),
      );
      expect(result.pruned).toBeUndefined();
      expect(renderAppsListResult(result)).not.toContain("Pruned");
    });
  });

  test("prunes only stale records whose exact provider confirms no owned resources", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const landoPath = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans", "alpha.json");
      const dockerPath = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans", "beta.json");
      await mkdir(join(landoPath, ".."), { recursive: true });
      await mkdir(join(dockerPath, ".."), { recursive: true });
      await writeFile(
        landoPath,
        JSON.stringify(stateEnvelope("alpha", "alpha", "/missing/alpha", [], "lando")),
      );
      await writeFile(
        dockerPath,
        JSON.stringify(stateEnvelope("beta", "beta", "/missing/beta", [], "docker")),
      );

      const result = await runList(userDataRoot, {
        prune: true,
        providers: ["lando", "docker"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [],
            volumes: [],
          },
          {
            providerId: ProviderId.make("docker"),
            runtimeObservation: { state: "unobserved" },
            appliedPlans: [],
            services: [],
            volumes: [],
          },
        ],
      });

      expect(result.pruned?.map((entry) => entry.appId)).toEqual(["alpha"]);
      expect(result.apps.map((entry) => entry.appId)).toEqual(["beta"]);
      expect(await Bun.file(landoPath).exists()).toBe(false);
      expect(await Bun.file(dockerPath).exists()).toBe(true);
      expect(renderAppsListResult(result)).toContain(
        "Pruned 1 stale inventory entry:\n- alpha (lando) /missing/alpha",
      );
    });
  });

  test("does not prune stale state while the provider still owns an app resource", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const statePath = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans", "alpha.json");
      await mkdir(join(statePath, ".."), { recursive: true });
      await writeFile(
        statePath,
        JSON.stringify(stateEnvelope("alpha", "alpha", "/missing/alpha", [], "lando")),
      );

      const result = await runList(userDataRoot, {
        prune: true,
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [
              serviceInfo("alpha", "web", {
                providerId: "lando",
                appRoot: "/missing/alpha",
                dataRoot: canonicalRoot,
                status: "exited",
              }),
            ],
            volumes: [],
          },
        ],
      });

      expect(result.pruned).toEqual([]);
      expect(result.apps.map((entry) => entry.appId)).toEqual(["alpha"]);
      expect(await Bun.file(statePath).exists()).toBe(true);
    });
  });

  test("scopes runtime ownership to the proven root so a deleted checkout can be pruned", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const legacyDir = join(userDataRoot, "providers", "provider-lando", "apps");
      await mkdir(legacyDir, { recursive: true });
      const rootA = join(userDataRoot, "checkout-a");
      const rootB = join(userDataRoot, "checkout-b");
      await Promise.all([mkdir(rootA), mkdir(rootB)]);
      const fileA = join(legacyDir, "a.json");
      const fileB = join(legacyDir, "b.json");
      await writeFile(fileA, JSON.stringify(legacyEnvelope("twin", rootA)));
      await writeFile(fileB, JSON.stringify(legacyEnvelope("twin", rootB)));

      await rm(rootB, { recursive: true });
      const snapshotFor = (ownsMissingRoot: boolean): ProviderRuntimeSnapshot[] => [
        {
          providerId: ProviderId.make("lando"),
          runtimeObservation: { state: "running" },
          appliedPlans: [],
          services: [
            serviceInfo("twin", "web", { providerId: "lando", appRoot: rootA, dataRoot: canonicalRoot }),
          ],
          volumes: ownsMissingRoot
            ? [
                {
                  ref: { app: AppId.make("twin"), store: "data" },
                  identity: {
                    coordinationKey: "coord-twin",
                    nativeName: "twin_b",
                    generation: "11111111-1111-4111-8111-111111111111",
                    ownerRoot: AbsolutePath.make(rootB),
                    origin: "created",
                  },
                  labels: {
                    [APP_LABEL]: "twin",
                    [VOLUME_OWNER_LABEL]: rootB,
                    [LANDO_DATA_ROOT_LABEL]: canonicalRoot,
                  },
                } satisfies VolumeInfo,
              ]
            : [],
        },
      ];

      const listed = await runList(userDataRoot, { providers: ["lando"], snapshots: snapshotFor(true) });
      expect(
        listed.apps.map(({ appId, appRoot, status, stale }) => ({ appId, appRoot, status, stale })),
      ).toEqual([
        { appId: "twin", appRoot: rootA, status: "active", stale: undefined },
        { appId: "twin", appRoot: rootB, status: "stopped", stale: true },
      ]);

      const retained = await runList(userDataRoot, {
        prune: true,
        providers: ["lando"],
        snapshots: snapshotFor(true),
      });
      expect(retained.pruned).toEqual([]);
      expect(await Bun.file(fileB).exists()).toBe(true);

      const result = await runList(userDataRoot, {
        prune: true,
        providers: ["lando"],
        snapshots: snapshotFor(false),
      });
      expect(result.pruned?.map((entry) => entry.appRoot)).toEqual([rootB]);
      expect(result.apps).toMatchObject([{ appId: "twin", appRoot: rootA, status: "active" }]);
      expect(await Bun.file(fileA).exists()).toBe(true);
      expect(await Bun.file(fileB).exists()).toBe(false);
    });
  });

  test("keeps a rootless owned resource blocking by app id", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const legacyDir = join(userDataRoot, "providers", "provider-lando", "apps");
      await mkdir(legacyDir, { recursive: true });
      const rootA = join(userDataRoot, "checkout-a");
      const rootB = join(userDataRoot, "checkout-b");
      await mkdir(rootA, { recursive: true });
      const fileA = join(legacyDir, "a.json");
      const fileB = join(legacyDir, "b.json");
      await writeFile(fileA, JSON.stringify(legacyEnvelope("twin", rootA)));
      await writeFile(fileB, JSON.stringify(legacyEnvelope("twin", rootB)));

      const result = await runList(userDataRoot, {
        prune: true,
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [serviceInfo("twin", "web", { providerId: "lando", dataRoot: canonicalRoot })],
            volumes: [],
          },
        ],
      });

      expect(result.pruned).toEqual([]);
      expect(await Bun.file(fileA).exists()).toBe(true);
      expect(await Bun.file(fileB).exists()).toBe(true);
    });
  });

  test("revalidates provider evidence under the app lock before pruning concurrent start state", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const statePath = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans", "alpha.json");
      await mkdir(join(statePath, ".."), { recursive: true });
      await writeFile(
        statePath,
        JSON.stringify(stateEnvelope("alpha", "alpha", "/missing/alpha", [], "lando")),
      );
      let evidenceReads = 0;

      const result = await runList(userDataRoot, {
        prune: true,
        providers: ["lando"],
        snapshots: () => {
          evidenceReads += 1;
          return {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services:
              evidenceReads === 1
                ? []
                : [
                    serviceInfo("alpha", "web", {
                      providerId: "lando",
                      appRoot: "/missing/alpha",
                      dataRoot: canonicalRoot,
                      status: "exited",
                    }),
                  ],
            volumes: [],
          };
        },
      });

      expect(evidenceReads).toBe(2);
      expect(result.pruned).toEqual([]);
      expect(result.apps.map((entry) => entry.appId)).toEqual(["alpha"]);
      expect(await Bun.file(statePath).exists()).toBe(true);
    });
  });

  test("does not prune stale state without provider confirmation", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const statePath = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans", "alpha.json");
      await mkdir(join(statePath, ".."), { recursive: true });
      await writeFile(
        statePath,
        JSON.stringify(stateEnvelope("alpha", "alpha", "/missing/alpha", [], "lando")),
      );

      const result = await runList(userDataRoot, { prune: true, providers: ["lando"] });
      expect(result.pruned).toEqual([]);
      expect(result.apps.map((entry) => entry.appId)).toEqual(["alpha"]);
      expect(await Bun.file(statePath).exists()).toBe(true);
    });
  });

  test("includes running labeled apps and the global app from any directory", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const result = await runList(userDataRoot, {
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            volumes: [],
            services: [
              serviceInfo("drupal-cms", "appserver", { providerId: "lando", dataRoot: canonicalRoot }),
              serviceInfo("drupal-cms", "database", { providerId: "lando", dataRoot: canonicalRoot }),
              serviceInfo("global", "traefik", { providerId: "lando", dataRoot: canonicalRoot }),
              serviceInfo("global", "mailpit", { providerId: "lando", dataRoot: canonicalRoot }),
            ],
          },
        ],
      });
      const names = result.apps.map((app) => app.appName);
      expect(names).toContain("drupal-cms");
      expect(names).toContain("global");
      expect(result.apps.find((app) => app.appId === "global")?.appRoot).toBe("");
      expect(result.apps.find((app) => app.appId === "drupal-cms")?.services).toEqual([
        "appserver",
        "database",
      ]);
    });
  });

  test("lists containers a failed start left beside the services it recorded", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const appRoot = join(userDataRoot, "app");
      const appliedDir = join(
        makeLandoPaths({ userDataRoot }).pluginStateDir("@lando/provider-lando"),
        "applied-plans",
      );
      await Promise.all([mkdir(appRoot), mkdir(appliedDir, { recursive: true })]);
      await writeFile(
        join(appliedDir, "app.json"),
        JSON.stringify(stateEnvelope("app", "app", appRoot, ["keep"])),
      );
      const listed = (services: ReadonlyArray<ServiceRuntimeInfo>, prune = false) =>
        runList(userDataRoot, {
          prune,
          providers: ["lando"],
          snapshots: [
            {
              providerId: ProviderId.make("lando"),
              runtimeObservation: { state: "running" },
              appliedPlans: [],
              services,
              volumes: [],
            },
          ],
        }).then(({ apps }) => apps.map(({ appId, services, status }) => ({ appId, services, status })));
      const container = (
        app: string,
        service: string,
        status: "running" | "exited",
        dataRoot: string = canonicalRoot,
      ) => serviceInfo(app, service, { providerId: "lando", appRoot, status, dataRoot });

      expect(
        await listed([
          container("app", "keep", "exited"),
          container("app", "web", "exited"),
          container("app", "elsewhere", "exited", "/another-data-root"),
        ]),
      ).toEqual([{ appId: "app", services: ["keep", "web"], status: "stopped" }]);
      expect(await listed([container("app", "keep", "exited"), container("app", "web", "running")])).toEqual([
        { appId: "app", services: ["keep", "web"], status: "active" },
      ]);
      // An app whose first start failed has no record at all.
      expect(await listed([container("first", "web", "exited")])).toContainEqual({
        appId: "first",
        services: ["web"],
        status: "stopped",
      });
      expect(
        await listed([container("first", "web", "exited"), container("first", "db", "running")]),
      ).toContainEqual({ appId: "first", services: ["db", "web"], status: "active" });
    });
  });

  test("never prunes an app whose only container is a stopped leftover", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const appRoot = join(userDataRoot, "deleted-app");
      const result = await runList(userDataRoot, {
        prune: true,
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [
              serviceInfo("first", "web", {
                providerId: "lando",
                appRoot,
                status: "exited",
                dataRoot: canonicalRoot,
              }),
            ],
            volumes: [],
          },
        ],
      });

      expect(result.apps).toMatchObject([{ appId: "first", status: "stopped", stale: true }]);
      expect(result.pruned).toEqual([]);
      expect(result.pruneFailures ?? []).toEqual([]);
    });
  });

  test("merges persisted plan roots with running container services", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const appliedDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      await mkdir(appliedDir, { recursive: true });
      await writeFile(
        join(appliedDir, "drupal-cms.json"),
        JSON.stringify(stateEnvelope("drupal-cms", "drupal-cms", "/workspace/drupal-cms", ["appserver"])),
      );
      const result = await runList(userDataRoot, {
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            volumes: [],
            services: [
              serviceInfo("drupal-cms", "appserver", {
                providerId: "lando",
                appRoot: "/workspace/drupal-cms",
                dataRoot: canonicalRoot,
              }),
              serviceInfo("drupal-cms", "database", {
                providerId: "lando",
                appRoot: "/workspace/drupal-cms",
                dataRoot: canonicalRoot,
              }),
            ],
          },
        ],
      });
      expect(result.apps).toEqual([
        {
          appId: "drupal-cms",
          appName: "drupal-cms",
          providerId: "lando",
          appRoot: "/workspace/drupal-cms",
          services: ["appserver", "database"],
          status: "active",
          stale: true,
        },
      ]);
    });
  });

  test("lists the same id at two roots as two rows and matches active by full identity", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const rootA = join(userDataRoot, "one");
      const rootB = join(userDataRoot, "two");
      const paths = makeLandoPaths({ userDataRoot });
      const appliedDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      await mkdir(appliedDir, { recursive: true });
      await writeFile(
        join(appliedDir, "one.json"),
        JSON.stringify(stateEnvelope("twin", "twin", rootA, ["web"])),
      );
      await writeFile(
        join(appliedDir, "two.json"),
        JSON.stringify(stateEnvelope("twin", "twin", rootB, ["web"])),
      );
      const result = await runList(userDataRoot, {
        providers: ["lando"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            volumes: [],
            services: [
              serviceInfo("twin", "web", { providerId: "lando", appRoot: rootA, dataRoot: canonicalRoot }),
            ],
          },
        ],
      });
      expect(result.apps.map((app) => [app.appRoot, app.status]).sort()).toEqual([
        [rootA, "active"],
        [rootB, "stopped"],
      ]);
    });
  });

  test("does not treat applied plans as proof for an unlabeled container without an adoption receipt", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const podmanRoot = paths.pluginStateDir("@lando/provider-podman");
      await mkdir(podmanRoot, { recursive: true });
      const appRoot = join(userDataRoot, "legacy-app");
      await mkdir(appRoot, { recursive: true });
      await writeFile(
        join(podmanRoot, "applied-plans.json"),
        JSON.stringify({
          version: APPLIED_STATE_VERSION,
          data: { legacy: stateEnvelope("legacy", "legacy", appRoot, ["web"], "podman").data },
        }),
      );

      const unlabeledServices: ServiceRuntimeInfo[] = [
        serviceInfo("legacy", "web", { providerId: "podman", appRoot, containerId: "legacy-web" }),
        serviceInfo("legacy", "web", {
          providerId: "podman",
          appRoot: join(userDataRoot, "wrong-checkout"),
          containerId: "wrong-web",
        }),
        serviceInfo("peer", "web", {
          providerId: "podman",
          appRoot: join(userDataRoot, "peer-app"),
          dataRoot: `${canonicalRoot}-peer`,
          containerId: "peer-web",
        }),
        serviceInfo("foreign", "web", {
          providerId: "podman",
          appRoot: join(userDataRoot, "foreign-app"),
          containerId: "foreign-web",
        }),
      ];

      // Without an adoption receipt, unlabeled containers do not show up as active.
      const withoutReceipts = await runList(userDataRoot, {
        providers: ["podman"],
        snapshots: [
          {
            providerId: ProviderId.make("podman"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: unlabeledServices,
            volumes: [],
          },
        ],
      });
      expect(withoutReceipts.apps).toMatchObject([{ appId: "legacy", status: "stopped", appRoot }]);

      // With a matching adoption receipt, only the receipt-proven container is active; peer/foreign stay hidden.
      const withReceipts = await runList(userDataRoot, {
        providers: ["podman"],
        resourceOwnership: (_id, root) =>
          Effect.succeed(
            root === appRoot
              ? {
                  appRoot: AbsolutePath.make(appRoot),
                  ownerKey: "owner",
                  providerId: ProviderId.make("podman"),
                  appIds: [AppId.make("legacy")],
                  members: [
                    {
                      kind: "container",
                      appId: AppId.make("legacy"),
                      nativeName: landoServiceContainerName("legacy", "web"),
                      nativeId: "legacy-web",
                      dataRoot: AbsolutePath.make(canonicalRoot),
                    },
                  ],
                }
              : undefined,
          ),
        snapshots: [
          {
            providerId: ProviderId.make("podman"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: unlabeledServices,
            volumes: [],
          },
        ],
      });
      expect(withReceipts.apps).toMatchObject([{ appId: "legacy", status: "active", appRoot }]);
      expect(withReceipts.apps.map((app) => app.appId)).not.toContain("peer");
      expect(withReceipts.apps.map((app) => app.appId)).not.toContain("foreign");
    });
  });

  test("discovers containers and volumes across real lando and docker Unix sockets via Registry", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const paths = makeLandoPaths({ platform: "linux", userDataRoot });
      await mkdir(paths.runtimeRunDir, { recursive: true });
      const dockerSocketPath = join(userDataRoot, "docker.sock");
      const podmanHits: string[] = [];
      const dockerHits: string[] = [];

      const podmanServer = createServer((request, response) => {
        podmanHits.push(request.url ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        if (request.url?.includes("/libpod/info")) {
          response.end(JSON.stringify({ host: {}, version: { Version: "5.4.0" } }));
          return;
        }
        if (request.url?.includes("/containers/json")) {
          response.end(
            JSON.stringify([
              {
                Id: "lando-web-id",
                Names: [`/${landoServiceContainerName("managed-app", "web")}`],
                State: "running",
                Labels: {
                  [APP_LABEL]: "managed-app",
                  [SERVICE_LABEL]: "web",
                  [PROVIDER_LABEL]: "lando",
                  [LANDO_DATA_ROOT_LABEL]: canonicalRoot,
                },
              },
              {
                Id: "peer-web-id",
                Names: [`/${landoServiceContainerName("peer", "web")}`],
                State: "running",
                Labels: {
                  [APP_LABEL]: "peer",
                  [SERVICE_LABEL]: "web",
                  [PROVIDER_LABEL]: "lando",
                  [LANDO_DATA_ROOT_LABEL]: `${canonicalRoot}-peer`,
                },
              },
              {
                Id: "stopped-web-id",
                Names: [`/${landoServiceContainerName("stopped-only", "web")}`],
                State: "exited",
                Labels: {
                  [APP_LABEL]: "stopped-only",
                  [SERVICE_LABEL]: "web",
                  [PROVIDER_LABEL]: "lando",
                  [LANDO_DATA_ROOT_LABEL]: canonicalRoot,
                },
              },
            ]),
          );
          return;
        }
        if (request.url?.includes("/volumes")) {
          response.end(
            JSON.stringify({
              Volumes: [
                {
                  Name: "vol_data",
                  Labels: {
                    [APP_LABEL]: "volume-only",
                    [STORE_LABEL]: "data",
                    [VOLUME_INSTANCE_LABEL]: "11111111-1111-4111-8111-111111111111",
                    [LANDO_DATA_ROOT_LABEL]: canonicalRoot,
                    [VOLUME_OWNER_LABEL]: "/volumes/alpha",
                  },
                },
              ],
            }),
          );
          return;
        }
        response.end(JSON.stringify({ ID: "podman-daemon-id" }));
      });

      const dockerServer = createServer((request, response) => {
        dockerHits.push(request.url ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        if (request.url?.includes("/_ping")) {
          response.end("OK");
          return;
        }
        if (request.url?.includes("/containers/json")) {
          response.end(
            JSON.stringify([
              {
                Id: "docker-web-id",
                Names: [`/${landoServiceContainerName("host-app", "web")}`],
                State: "running",
                Labels: {
                  [APP_LABEL]: "host-app",
                  [SERVICE_LABEL]: "web",
                  [PROVIDER_LABEL]: "docker",
                  [LANDO_DATA_ROOT_LABEL]: canonicalRoot,
                },
              },
            ]),
          );
          return;
        }
        if (request.url?.includes("/volumes")) {
          response.end(JSON.stringify({ Volumes: [] }));
          return;
        }
        response.end(JSON.stringify({ ServerVersion: "27.0.0" }));
      });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          podmanServer.listen(paths.providerSocketPath, () => resolve());
          podmanServer.on("error", reject);
        }),
        new Promise<void>((resolve, reject) => {
          dockerServer.listen(dockerSocketPath, () => resolve());
          dockerServer.on("error", reject);
        }),
      ]);

      try {
        const env = { DOCKER_HOST: `unix://${dockerSocketPath}` };
        const registryLayer = makePluginRegistryLayer([landoPlugin, dockerPlugin], userDataRoot, env);
        const listResult = await Effect.runPromise(
          listServices({ userDataRoot, userCacheRoot: userDataRoot }).pipe(
            Effect.provide(registryLayer),
            Effect.provide(fakeConfigService()),
            Effect.provideService(PathsService, paths),
            Effect.provideService(CliInvocation, { ...processInvocationContext(), env }),
          ),
        );
        expect(listResult.apps.map((app) => [app.appId, app.providerId, app.status])).toEqual([
          ["host-app", "docker", "active"],
          ["managed-app", "lando", "active"],
        ]);
        expect(podmanHits.some((url) => url.includes("/containers/json") && url.includes("all=true"))).toBe(
          true,
        );
        expect(dockerHits.some((url) => url.includes("/containers/json"))).toBe(true);

        const inventory = await Effect.runPromise(
          observeHostInventory().pipe(
            Effect.provide(registryLayer),
            Effect.provideService(PathsService, paths),
          ),
        );
        const projected = projectInventoryEntries(inventory);
        expect(projected.ownedResources).toEqual(
          expect.arrayContaining([
            { providerId: "lando", appId: "managed-app" },
            { providerId: "lando", appId: "stopped-only" },
            { providerId: "lando", appId: "volume-only", appRoot: "/volumes/alpha" },
            { providerId: "docker", appId: "host-app" },
          ]),
        );
      } finally {
        await Promise.all([
          new Promise<void>((resolve) => podmanServer.close(() => resolve())),
          new Promise<void>((resolve) => dockerServer.close(() => resolve())),
        ]);
      }
    }, socketTmp);
  });
});

describe("apps:list inventory contract & regression coverage", () => {
  test("reports corrupt applied state in inventoryFailures with exitCode 1 while preserving healthy apps", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const landoDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      const dockerDir = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
      await mkdir(landoDir, { recursive: true });
      await mkdir(dockerDir, { recursive: true });
      await writeFile(join(landoDir, "broken.json"), "{not-valid-json");
      await writeFile(
        join(dockerDir, "healthy.json"),
        JSON.stringify(stateEnvelope("healthy", "healthy", "/srv/healthy", ["web"], "docker")),
      );

      const result = await runList(userDataRoot, { providers: ["lando", "docker"] });
      expect(result.apps).toMatchObject([{ appId: "healthy", providerId: "docker", status: "unknown" }]);
      expect(result.inventoryFailures).toHaveLength(1);
      expect(result.inventoryFailures?.[0]).toMatchObject({
        providerId: "lando",
        appId: "broken",
        reason: "unreadable",
      });
      expect(listSpec.completion?.(result, {})).toEqual({ ok: false, exitCode: 1 });
    });
  });

  test("reports newer-version applied state in appliedStateIssues and exits 0", async () => {
    await withTempRoot(async (userDataRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const landoDir = join(paths.pluginStateDir("@lando/provider-lando"), "applied-plans");
      await mkdir(landoDir, { recursive: true });
      await writeFile(
        join(landoDir, "future.json"),
        JSON.stringify({
          version: APPLIED_STATE_VERSION + 1,
          writtenBy: "4.99.0",
          data: makePlan("future", "future", "/srv/future", ["web"], "lando"),
        }),
      );

      const result = await runList(userDataRoot, { providers: ["lando"] });
      expect(result.apps).toEqual([]);
      expect(result.inventoryFailures).toBeUndefined();
      expect(result.appliedStateIssues).toHaveLength(1);
      expect(result.appliedStateIssues?.[0]).toMatchObject({
        reason: "newer-version",
        providerId: "lando",
        appId: "future",
        storedVersion: APPLIED_STATE_VERSION + 1,
        supportedVersion: APPLIED_STATE_VERSION,
        writtenBy: "4.99.0",
      });
      expect(listSpec.completion?.(result, {})).toEqual({ ok: true, exitCode: 0 });
    });
  });

  test("discovers apps from a custom third-party RuntimeProvider registered in RuntimeProviderRegistry", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const customId = ProviderId.make("custom-cloud");
      const appRoot = join(userDataRoot, "cloud-app");
      await mkdir(appRoot, { recursive: true });
      const persistedPlan = makePlan("cloud-persisted", "Cloud Persisted", appRoot, ["api"], "custom-cloud");
      const customProvider: RuntimeProviderShape = {
        ...makeTestRuntimeProvider(),
        id: customId,
        appliedPlans: Effect.succeed([persistedPlan]),
        getStatus: Effect.succeed({ state: "running", message: "custom running" }),
        list: () =>
          Effect.succeed([
            serviceInfo("cloud-live", "worker", { providerId: "custom-cloud", dataRoot: canonicalRoot }),
          ]),
      };
      const baseDeclaredCapabilities = landoPlugin.runtimeProviders?.get(
        ProviderId.make("lando"),
      )?.declaredCapabilities;
      if (baseDeclaredCapabilities === undefined) throw new Error("missing lando declaredCapabilities");
      const customPlugin = definePlugin({
        name: "@example/provider-custom-cloud",
        manifest: {
          ...landoPlugin.manifest,
          name: PluginName.make("@example/provider-custom-cloud"),
          version: "1.0.0",
          contributes: { providers: [{ id: "custom-cloud" }] },
        },
        runtimeProviders: new Map([
          [
            customId,
            {
              id: customId,
              declaredCapabilities: baseDeclaredCapabilities,
              appliedStateInventory: () => Effect.succeed({ plans: [persistedPlan], unreadable: [] }),
              readAppliedPlanStrict: () => Effect.succeed(persistedPlan),
              make: () => Effect.succeed(customProvider),
            },
          ],
        ]),
      });

      const paths = makeLandoPaths({ platform: "linux", userDataRoot });
      const result = await Effect.runPromise(
        listServices({ userDataRoot, userCacheRoot: userDataRoot }).pipe(
          Effect.provide(makePluginRegistryLayer([customPlugin], userDataRoot)),
          Effect.provide(fakeConfigService()),
          Effect.provideService(PathsService, paths),
        ),
      );
      expect(result.apps).toEqual([
        {
          appId: "cloud-persisted",
          appName: "Cloud Persisted",
          providerId: "custom-cloud",
          appRoot,
          services: ["api"],
          status: "stopped",
        },
        {
          appId: "cloud-live",
          appName: "cloud-live",
          providerId: "custom-cloud",
          appRoot: "",
          services: ["worker"],
          status: "active",
        },
      ]);
    });
  });

  test("deduplicates containers reported by two providers sharing one daemon and credits the owner", async () => {
    await withTempRoot(async (userDataRoot, canonicalRoot) => {
      const paths = makeLandoPaths({ userDataRoot });
      const dockerDir = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
      await mkdir(dockerDir, { recursive: true });
      await writeFile(
        join(dockerDir, "shared-app.json"),
        JSON.stringify(stateEnvelope("shared-app", "Shared App", "/srv/shared-app", ["web"], "docker")),
      );

      const sharedCtrId = "shared-daemon-container-123";
      const result = await runList(userDataRoot, {
        providers: ["lando", "docker"],
        snapshots: [
          {
            providerId: ProviderId.make("lando"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            volumes: [],
            services: [
              serviceInfo("shared-app", "web", {
                providerId: "lando",
                appRoot: "/srv/shared-app",
                dataRoot: canonicalRoot,
                containerId: sharedCtrId,
                labels: { [PROVIDER_LABEL]: "docker" },
              }),
            ],
          },
          {
            providerId: ProviderId.make("docker"),
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            volumes: [],
            services: [
              serviceInfo("shared-app", "web", {
                providerId: "docker",
                appRoot: "/srv/shared-app",
                dataRoot: canonicalRoot,
                containerId: sharedCtrId,
                labels: { [PROVIDER_LABEL]: "docker" },
              }),
            ],
          },
        ],
      });

      expect(result.apps).toEqual([
        {
          appId: "shared-app",
          appName: "Shared App",
          providerId: "docker",
          appRoot: "/srv/shared-app",
          services: ["web"],
          status: "active",
          stale: true,
        },
      ]);
    });
  });

  test("single-probe runtimeIdle marks persisted apps stopped without duplicate getStatus calls or pruning", async () => {
    await withTempRoot(async (userDataRoot) => {
      const idleId = ProviderId.make("lando");
      let statusCalls = 0;
      const persistedPlan = makePlan(
        "idle-stale",
        "idle-stale",
        join(userDataRoot, "gone"),
        ["web"],
        "lando",
      );
      const customProvider: RuntimeProviderShape = {
        ...makeTestRuntimeProvider(),
        id: idleId,
        appliedPlans: Effect.succeed([persistedPlan]),
        getStatus: Effect.sync(() => {
          statusCalls += 1;
          return { state: "idle" as const, message: "idle (starts on demand)" };
        }),
      };
      const baseDeclaredCapabilities = landoPlugin.runtimeProviders?.get(
        ProviderId.make("lando"),
      )?.declaredCapabilities;
      if (baseDeclaredCapabilities === undefined) throw new Error("missing lando declaredCapabilities");
      const idlePlugin = definePlugin({
        name: "@lando/provider-lando",
        manifest: landoPlugin.manifest,
        runtimeProviders: new Map([
          [
            idleId,
            {
              id: idleId,
              declaredCapabilities: baseDeclaredCapabilities,
              appliedStateInventory: () => Effect.succeed({ plans: [persistedPlan], unreadable: [] }),
              readAppliedPlanStrict: () => Effect.succeed(persistedPlan),
              make: () => Effect.succeed(customProvider),
            },
          ],
        ]),
      });

      const paths = makeLandoPaths({ platform: "linux", userDataRoot });
      const registryLayer = makePluginRegistryLayer([idlePlugin], userDataRoot);

      const listResult = await Effect.runPromise(
        listServices({ userDataRoot, userCacheRoot: userDataRoot }).pipe(
          Effect.provide(registryLayer),
          Effect.provide(fakeConfigService()),
          Effect.provideService(PathsService, paths),
        ),
      );
      expect(statusCalls).toBe(1);
      expect(listResult.apps).toMatchObject([{ appId: "idle-stale", status: "stopped", stale: true }]);

      const pruneResult = await Effect.runPromise(
        listServicesWithPrune({ userDataRoot, userCacheRoot: userDataRoot }).pipe(
          Effect.provide(
            Layer.mergeAll(
              registryLayer,
              fakeConfigService(),
              Layer.succeed(PathsService, paths),
              Layer.succeed(StateStore, makeStateStore({ privateFileAccess: ownerOnlyFileAccess })),
              PrivateFileAccessService.layer,
              BunFileSystem.layer,
            ),
          ),
        ),
      );
      expect(statusCalls).toBe(2);
      expect(pruneResult.pruned).toEqual([]);
      expect(pruneResult.apps).toMatchObject([{ appId: "idle-stale", status: "stopped", stale: true }]);
    });
  });

  test.skipIf(process.platform === "win32")(
    "discovers and prunes an installed third-party provider plugin via makeLandoRuntime",
    async () => {
      await withTempRoot(async (_authoredRoot, canonicalRoot) => {
        const paths = makeLandoPaths({ platform: "linux", userDataRoot: canonicalRoot });
        await mkdir(paths.runtimeRunDir, { recursive: true });
        await mkdir(join(canonicalRoot, "xdg-run"), { recursive: true });

        const pluginName = "@example/custom-cloud";
        const providerId = "custom-cloud";
        const pluginDir = join(canonicalRoot, "plugins", "custom-cloud");
        await mkdir(pluginDir, { recursive: true });
        await writeFile(
          join(pluginDir, "package.json"),
          JSON.stringify({
            name: pluginName,
            version: "1.0.0",
            type: "module",
            landoPlugin: {
              name: pluginName,
              version: "1.0.0",
              api: 4,
              entry: "./index.js",
              contributes: { providers: [providerId] },
            },
          }),
        );
        await writeFile(
          join(pluginDir, "index.js"),
          [
            `import { readdir, readFile } from "node:fs/promises";`,
            `import { join } from "node:path";`,
            `import { Effect, Schema } from ${JSON.stringify(import.meta.resolve("effect"))};`,
            `import { PathsService } from ${JSON.stringify(import.meta.resolve("@lando/sdk/services"))};`,
            `import { makeTestRuntimeProvider } from ${JSON.stringify(import.meta.resolve("@lando/sdk/test"))};`,
            "",
            `const readPlansDir = (paths, pluginId) => join(paths.pluginStateDir(pluginId), "applied-plans");`,
            "const PlanIdentity = Schema.Struct({ id: Schema.String, root: Schema.String });",
            "",
            "export const plugin = {",
            `  name: ${JSON.stringify(pluginName)},`,
            "  manifest: {",
            `    name: ${JSON.stringify(pluginName)},`,
            `    version: "1.0.0",`,
            "    api: 4,",
            `    entry: "./index.js",`,
            `    contributes: { providers: [${JSON.stringify(providerId)}] },`,
            "  },",
            "  runtimeProviders: new Map([",
            "    [",
            `      ${JSON.stringify(providerId)},`,
            "      {",
            `        id: ${JSON.stringify(providerId)},`,
            "        appliedStateInventory: (ctx) =>",
            "          Effect.gen(function* () {",
            "            const paths = yield* PathsService;",
            "            const dir = readPlansDir(paths, ctx.id);",
            "            const files = yield* Effect.promise(() => readdir(dir).catch(() => []));",
            "            const plans = [];",
            "            for (const file of files) {",
            `              if (!file.endsWith(".json")) continue;`,
            `              const text = yield* Effect.promise(() => readFile(join(dir, file), "utf8").catch(() => undefined));`,
            "              if (text === undefined) continue;",
            "              const parsed = JSON.parse(text);",
            "              if (parsed?.data !== undefined) plans.push(parsed.data);",
            "            }",
            "            return { plans, unreadable: [] };",
            "          }),",
            "        readAppliedPlanStrict: (ctx, appId) =>",
            "          Effect.gen(function* () {",
            "            const paths = yield* PathsService;",
            "            const file = join(readPlansDir(paths, ctx.id), `${appId}.json`);",
            `            const text = yield* Effect.promise(() => readFile(file, "utf8").catch(() => undefined));`,
            "            if (text === undefined) return undefined;",
            "            return JSON.parse(text).data;",
            "          }),",
            "        pruneAppliedPlan: (ctx, target) =>",
            "          Effect.flatMap(",
            "            ctx.stateStore.open({",
            `              namespace: "applied-plans",`,
            "              key: `${target.appId}.json`,",
            "              schema: PlanIdentity,",
            `              version: ${APPLIED_STATE_VERSION},`,
            `              codec: "json",`,
            "              mode: 0o600,",
            `              lock: "advisory",`,
            `              onCorrupt: "fail",`,
            "            }),",
            "            (bucket) =>",
            "              bucket.mutate((plan) =>",
            "                Effect.succeed(",
            "                  plan !== null && plan.id === target.appId && plan.root === target.appRoot",
            `                    ? { _tag: "Remove", result: { status: "removed" } }`,
            `                    : { _tag: "Keep", result: { status: "kept" } },`,
            "                ),",
            "              ),",
            "          ),",
            "        make: () =>",
            "          Effect.succeed({",
            "            ...makeTestRuntimeProvider(),",
            `            id: ${JSON.stringify(providerId)},`,
            `            displayName: "Custom Cloud",`,
            "          }),",
            "      },",
            "    ],",
            "  ]),",
            "};",
          ].join("\n"),
        );
        await writeFile(
          join(canonicalRoot, "plugins", "registry.json"),
          JSON.stringify({
            [pluginName]: { name: pluginName, version: "1.0.0", path: pluginDir },
          }),
        );

        const appliedDir = join(paths.pluginStateDir(pluginName), "applied-plans");
        const staleFile = join(appliedDir, "cloud-stale.json");
        await mkdir(appliedDir, { recursive: true });
        await writeFile(
          staleFile,
          JSON.stringify(
            stateEnvelope(
              "cloud-stale",
              "Cloud Stale",
              join(canonicalRoot, "missing-cloud-app"),
              ["web"],
              providerId,
            ),
          ),
        );

        const socketPath = join(canonicalRoot, "engine.sock");
        const server = createServer((request, response) => {
          const url = request.url ?? "";
          if (url.includes("/_ping")) {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end("OK");
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          if (url.includes("/libpod/info")) {
            response.end(JSON.stringify({ host: {}, version: { Version: "5.4.0" } }));
            return;
          }
          if (url.includes("/info")) {
            response.end(JSON.stringify({ ServerVersion: "27.0.0" }));
            return;
          }
          if (url.includes("/version")) {
            response.end(JSON.stringify({ Version: "27.0.0" }));
            return;
          }
          if (url.includes("/containers/json")) {
            response.end("[]");
            return;
          }
          if (url.includes("/volumes")) {
            response.end(JSON.stringify({ Volumes: [] }));
            return;
          }
          response.end("{}");
        });
        await new Promise<void>((resolve, reject) => {
          server.listen(socketPath, () => resolve());
          server.on("error", reject);
        });

        try {
          const env = {
            ...process.env,
            HOME: canonicalRoot,
            XDG_RUNTIME_DIR: join(canonicalRoot, "xdg-run"),
            DOCKER_HOST: `unix://${socketPath}`,
            LANDO_TEST_PODMAN_SOCKET: socketPath,
          };
          const invocation = { ...processInvocationContext(), env };
          const runtimeLayer = makeLandoRuntime({
            bootstrap: "minimal",
            configSources: { user: false, env: false },
            config: {
              telemetry: { enabled: false },
              userDataRoot: canonicalRoot,
              userCacheRoot: canonicalRoot,
              userConfRoot: join(canonicalRoot, "conf"),
              systemPluginRoot: join(canonicalRoot, "system-plugins"),
            },
          });

          const listResult = await Effect.runPromise(
            listServices().pipe(
              Effect.provide(runtimeLayer),
              Effect.provideService(CliInvocation, invocation),
            ),
          );
          expect(listResult.inventoryFailures ?? []).toEqual([]);
          expect(listResult.apps).toMatchObject([
            { appId: "cloud-stale", providerId, status: "stopped", stale: true },
          ]);
          expect(listSpec.completion?.(listResult, {})).toEqual({ ok: true, exitCode: 0 });

          const pruneResult = await Effect.runPromise(
            listServicesWithPrune().pipe(
              Effect.provide(runtimeLayer),
              Effect.provideService(CliInvocation, invocation),
            ),
          );
          expect(pruneResult.pruned).toMatchObject([{ appId: "cloud-stale", providerId }]);
          expect(pruneResult.apps).toEqual([]);
          expect(await Bun.file(staleFile).exists()).toBe(false);
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports loadFailure for broken installed provider plugin in inventoryFailures and exit 1 while retaining healthy apps",
    async () => {
      await withTempRoot(async (_authoredRoot, canonicalRoot) => {
        const paths = makeLandoPaths({ platform: "linux", userDataRoot: canonicalRoot });
        await mkdir(paths.runtimeRunDir, { recursive: true });
        await mkdir(join(canonicalRoot, "xdg-run"), { recursive: true });

        const pluginName = "@example/broken-cloud";
        const providerId = "broken-cloud";
        const pluginDir = join(canonicalRoot, "plugins", "broken-cloud");
        await mkdir(pluginDir, { recursive: true });
        await writeFile(
          join(pluginDir, "package.json"),
          JSON.stringify({
            name: pluginName,
            version: "1.0.0",
            type: "module",
            landoPlugin: {
              name: pluginName,
              version: "1.0.0",
              api: 4,
              entry: "./missing-entry.js",
              contributes: { providers: [providerId] },
            },
          }),
        );
        await writeFile(
          join(canonicalRoot, "plugins", "registry.json"),
          JSON.stringify({
            [pluginName]: { name: pluginName, version: "1.0.0", path: pluginDir },
          }),
        );

        const appRoot = join(canonicalRoot, "healthy-docker-app");
        await mkdir(appRoot, { recursive: true });
        const dockerDir = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
        await mkdir(dockerDir, { recursive: true });
        await writeFile(
          join(dockerDir, "healthy-docker.json"),
          JSON.stringify(stateEnvelope("healthy-docker", "Healthy Docker", appRoot, ["web"], "docker")),
        );

        const socketPath = join(canonicalRoot, "engine.sock");
        const server = createServer((request, response) => {
          const url = request.url ?? "";
          if (url.includes("/_ping")) {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end("OK");
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          if (url.includes("/libpod/info")) {
            response.end(JSON.stringify({ host: {}, version: { Version: "5.4.0" } }));
            return;
          }
          if (url.includes("/info")) {
            response.end(JSON.stringify({ ServerVersion: "27.0.0" }));
            return;
          }
          if (url.includes("/version")) {
            response.end(JSON.stringify({ Version: "27.0.0" }));
            return;
          }
          if (url.includes("/containers/json")) {
            response.end("[]");
            return;
          }
          if (url.includes("/volumes")) {
            response.end(JSON.stringify({ Volumes: [] }));
            return;
          }
          response.end("{}");
        });
        await new Promise<void>((resolve, reject) => {
          server.listen(socketPath, () => resolve());
          server.on("error", reject);
        });

        try {
          const env = {
            ...process.env,
            HOME: canonicalRoot,
            XDG_RUNTIME_DIR: join(canonicalRoot, "xdg-run"),
            DOCKER_HOST: `unix://${socketPath}`,
            LANDO_TEST_PODMAN_SOCKET: socketPath,
          };
          const invocation = { ...processInvocationContext(), env };
          const runtimeLayer = makeLandoRuntime({
            bootstrap: "minimal",
            configSources: { user: false, env: false },
            config: {
              telemetry: { enabled: false },
              userDataRoot: canonicalRoot,
              userCacheRoot: canonicalRoot,
              userConfRoot: join(canonicalRoot, "conf"),
              systemPluginRoot: join(canonicalRoot, "system-plugins"),
            },
          });

          const listResult = await Effect.runPromise(
            listServices().pipe(
              Effect.provide(runtimeLayer),
              Effect.provideService(CliInvocation, invocation),
            ),
          );
          expect(listResult.apps).toMatchObject([
            { appId: "healthy-docker", providerId: "docker", status: "stopped" },
          ]);
          expect(listResult.inventoryFailures).toMatchObject([{ providerId }]);
          expect(listSpec.completion?.(listResult, {})).toEqual({ ok: false, exitCode: 1 });
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });
    },
  );

  test("listServicesWithPrune honors overridden userDataRoot instead of outer PathsService", async () => {
    await withTempRoot(async (outerRoot) => {
      await withTempRoot(async (overrideRoot) => {
        const outerPaths = makeLandoPaths({ platform: "linux", userDataRoot: outerRoot });
        const overridePaths = makeLandoPaths({ platform: "linux", userDataRoot: overrideRoot });

        const outerFile = join(
          outerPaths.pluginStateDir("@lando/provider-lando"),
          "applied-plans",
          "outer-app.json",
        );
        const overrideFile = join(
          overridePaths.pluginStateDir("@lando/provider-lando"),
          "applied-plans",
          "override-app.json",
        );
        await mkdir(join(outerFile, ".."), { recursive: true });
        await mkdir(join(overrideFile, ".."), { recursive: true });
        await writeFile(
          outerFile,
          JSON.stringify(
            stateEnvelope("outer-app", "Outer App", join(outerRoot, "missing-outer"), ["web"], "lando"),
          ),
        );
        await writeFile(
          overrideFile,
          JSON.stringify(
            stateEnvelope(
              "override-app",
              "Override App",
              join(overrideRoot, "missing-override"),
              ["web"],
              "lando",
            ),
          ),
        );

        const landoId = ProviderId.make("lando");
        const baseContrib = landoPlugin.runtimeProviders?.get(landoId);
        if (baseContrib === undefined) throw new Error("missing lando contribution");
        const runningEmptyLandoPlugin: LandoPluginModule = definePlugin({
          name: landoPlugin.name,
          manifest: landoPlugin.manifest,
          runtimeProviders: new Map([
            [
              landoId,
              {
                ...baseContrib,
                make: () =>
                  Effect.succeed({
                    ...makeTestRuntimeProvider(),
                    id: landoId,
                    getStatus: Effect.succeed({ state: "running" as const, message: "ready" }),
                  }),
              },
            ],
          ]),
        });

        const pruneResult = await Effect.runPromise(
          listServicesWithPrune({ userDataRoot: overrideRoot, userCacheRoot: overrideRoot }).pipe(
            Effect.provide(
              Layer.mergeAll(
                makePluginRegistryLayer([runningEmptyLandoPlugin], overrideRoot),
                fakeConfigService(),
                Layer.succeed(PathsService, outerPaths),
                Layer.succeed(StateStore, makeStateStore({ privateFileAccess: ownerOnlyFileAccess })),
                PrivateFileAccessService.layer,
                BunFileSystem.layer,
              ),
            ),
          ),
        );

        expect(pruneResult.pruned).toMatchObject([{ appId: "override-app", providerId: "lando" }]);
        expect(pruneResult.apps).toEqual([]);
        expect(await Bun.file(overrideFile).exists()).toBe(false);
        expect(await Bun.file(outerFile).exists()).toBe(true);
      });
    });
  });

  test.skipIf(process.platform === "win32")(
    "isolates external plugin missing runtimeProviders contribution in inventoryFailures and exit 1",
    async () => {
      await withTempRoot(async (_authoredRoot, canonicalRoot) => {
        const paths = makeLandoPaths({ platform: "linux", userDataRoot: canonicalRoot });
        await mkdir(paths.runtimeRunDir, { recursive: true });
        await mkdir(join(canonicalRoot, "xdg-run"), { recursive: true });

        const pluginName = "@example/mismatch-cloud";
        const providerId = "mismatch-cloud";
        const pluginDir = join(canonicalRoot, "plugins", "mismatch-cloud");
        await mkdir(pluginDir, { recursive: true });
        await writeFile(
          join(pluginDir, "package.json"),
          JSON.stringify({
            name: pluginName,
            version: "1.0.0",
            type: "module",
            landoPlugin: {
              name: pluginName,
              version: "1.0.0",
              api: 4,
              entry: "./index.js",
              contributes: { providers: [providerId] },
            },
          }),
        );
        await writeFile(
          join(pluginDir, "index.js"),
          [
            "export const plugin = {",
            `  name: ${JSON.stringify(pluginName)},`,
            "  manifest: {",
            `    name: ${JSON.stringify(pluginName)},`,
            `    version: "1.0.0",`,
            "    api: 4,",
            `    entry: "./index.js",`,
            `    contributes: { providers: [${JSON.stringify(providerId)}] },`,
            "  },",
            "  runtimeProviders: new Map(),",
            "};",
          ].join("\n"),
        );
        await writeFile(
          join(canonicalRoot, "plugins", "registry.json"),
          JSON.stringify({
            [pluginName]: { name: pluginName, version: "1.0.0", path: pluginDir },
          }),
        );

        const appRoot = join(canonicalRoot, "healthy-docker-app");
        await mkdir(appRoot, { recursive: true });
        const dockerDir = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
        await mkdir(dockerDir, { recursive: true });
        await writeFile(
          join(dockerDir, "healthy-docker.json"),
          JSON.stringify(stateEnvelope("healthy-docker", "Healthy Docker", appRoot, ["web"], "docker")),
        );

        const socketPath = join(canonicalRoot, "engine.sock");
        const server = createServer((request, response) => {
          const url = request.url ?? "";
          if (url.includes("/_ping")) {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end("OK");
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          if (url.includes("/libpod/info")) {
            response.end(JSON.stringify({ host: {}, version: { Version: "5.4.0" } }));
            return;
          }
          if (url.includes("/info")) {
            response.end(JSON.stringify({ ServerVersion: "27.0.0" }));
            return;
          }
          if (url.includes("/version")) {
            response.end(JSON.stringify({ Version: "27.0.0" }));
            return;
          }
          if (url.includes("/containers/json")) {
            response.end("[]");
            return;
          }
          if (url.includes("/volumes")) {
            response.end(JSON.stringify({ Volumes: [] }));
            return;
          }
          response.end("{}");
        });
        await new Promise<void>((resolve, reject) => {
          server.listen(socketPath, () => resolve());
          server.on("error", reject);
        });

        try {
          const env = {
            ...process.env,
            HOME: canonicalRoot,
            XDG_RUNTIME_DIR: join(canonicalRoot, "xdg-run"),
            DOCKER_HOST: `unix://${socketPath}`,
            LANDO_TEST_PODMAN_SOCKET: socketPath,
          };
          const invocation = { ...processInvocationContext(), env };
          const runtimeLayer = makeLandoRuntime({
            bootstrap: "minimal",
            configSources: { user: false, env: false },
            config: {
              telemetry: { enabled: false },
              userDataRoot: canonicalRoot,
              userCacheRoot: canonicalRoot,
              userConfRoot: join(canonicalRoot, "conf"),
              systemPluginRoot: join(canonicalRoot, "system-plugins"),
            },
          });

          const listResult = await Effect.runPromise(
            listServices().pipe(
              Effect.provide(runtimeLayer),
              Effect.provideService(CliInvocation, invocation),
            ),
          );
          expect(listResult.apps).toMatchObject([
            { appId: "healthy-docker", providerId: "docker", status: "stopped" },
          ]);
          expect(listResult.inventoryFailures).toMatchObject([
            { providerId, operation: "load-contribution" },
          ]);
          expect(listSpec.completion?.(listResult, {})).toEqual({ ok: false, exitCode: 1 });
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });
    },
  );

  test("listServicesWithPrune delegates modern pruning to provider-owned pruneAppliedPlan", async () => {
    await withTempRoot(async (_authoredRoot, canonicalRoot) => {
      const customProviderId = ProviderId.make("custom-cloud");
      const missingRoot = join(canonicalRoot, "missing-custom-app");
      const plan = makePlan("custom-stale", "Custom Stale", missingRoot, ["web"], String(customProviderId));
      const pruneTargets: Array<{ readonly appId: string; readonly appRoot: string }> = [];
      let persisted = [plan];

      const customPlugin: LandoPluginModule = definePlugin({
        name: "@example/custom-prune",
        manifest: Schema.decodeUnknownSync(PluginManifest)({
          name: "@example/custom-prune",
          version: "1.0.0",
          api: 4,
          entry: "./index.js",
          contributes: { providers: [String(customProviderId)] },
        }),
        runtimeProviders: new Map([
          [
            customProviderId,
            {
              id: customProviderId,
              appliedStateInventory: () => Effect.succeed({ plans: persisted, unreadable: [] }),
              readAppliedPlanStrict: (_ctx, appId) =>
                Effect.succeed(persisted.find((item) => item.id === appId)),
              pruneAppliedPlan: (_ctx, target) =>
                Effect.sync(() => {
                  pruneTargets.push({ appId: String(target.appId), appRoot: target.appRoot });
                  const before = persisted.length;
                  persisted = persisted.filter(
                    (item) => item.id !== target.appId || item.root !== target.appRoot,
                  );
                  return persisted.length < before
                    ? { status: "removed" as const }
                    : { status: "kept" as const };
                }),
              make: () =>
                Effect.succeed({
                  ...makeTestRuntimeProvider(),
                  id: customProviderId,
                  getStatus: Effect.succeed({ state: "running" as const, message: "ready" }),
                }),
            },
          ],
        ]),
      });

      const paths = makeLandoPaths({ platform: "linux", userDataRoot: canonicalRoot });
      const pruneResult = await Effect.runPromise(
        listServicesWithPrune({ userDataRoot: canonicalRoot, userCacheRoot: canonicalRoot }).pipe(
          Effect.provide(
            Layer.mergeAll(
              makePluginRegistryLayer([customPlugin], canonicalRoot),
              fakeConfigService(),
              Layer.succeed(PathsService, paths),
              Layer.succeed(StateStore, makeStateStore({ privateFileAccess: ownerOnlyFileAccess })),
              PrivateFileAccessService.layer,
              BunFileSystem.layer,
            ),
          ),
        ),
      );

      expect(pruneTargets).toEqual([{ appId: "custom-stale", appRoot: missingRoot }]);
      expect(pruneResult.pruned).toMatchObject([
        { appId: "custom-stale", providerId: String(customProviderId) },
      ]);
      expect(pruneResult.apps).toEqual([]);
      expect(persisted).toEqual([]);
    });
  });
});
