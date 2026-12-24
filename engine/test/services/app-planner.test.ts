import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize } from "node:v8";
import {
  CapabilityError,
  LandofileValidationError,
  NotImplementedError,
  PluginLoadError,
  PublicationUnsupportedError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  AppPlan,
  BUILD_PREPARE_EXTENSION_KEY,
  ComposeDurationSecondsField,
  GlobalConfig,
  LandofileShape,
  LogSource,
  LogSourceId,
  PluginManifest,
  PluginName,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
  fileSyncVolumeName,
  formatValidationIssuePath,
  plannedFileSyncSessions,
} from "@lando/sdk/schema";
import type { AppFeatureDefinition, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import {
  AppPlanner,
  ConfigService,
  LandofileService,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
  planWithCapabilities,
} from "@lando/sdk/test";
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  References,
  Result,
  Schema,
  Tracer,
} from "effect";
import { APP_PLAN_CACHE_HEADER_BYTES, writeCachedAppPlan } from "../../src/cache/app-plan.ts";
import { appPlanCachePath } from "../../src/cache/paths.ts";
import * as AppCacheService from "../../src/cache/service.ts";
import { normalizeFileSyncBundle } from "../../src/operations/file-sync-bundle.ts";
import { infoForPlan } from "../../src/operations/info.ts";
import { projectFileSyncPolicy } from "../../src/operations/info-file-sync.ts";
import { selectInfoPlan } from "../../src/operations/service-selection.ts";
import { BUILD_PREPARE_NOT_RUN_EXTENSION_KEY } from "../../src/planner/build-prepare.ts";
import { resolvePinnedArtifactTag } from "../../src/planner/service-types.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { LANDO_BASE_DEFAULT_FEATURE_IDS } from "../../src/services/base/lando.ts";
import { GlobalConfigSources } from "../../src/services/config.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { HOST_INTERNAL_ALIAS, HOST_IP_ENV_KEY } from "../../src/subsystems/networking.ts";
import { makeLegacyServiceTypeFake } from "../_support/legacy-service-type.ts";
import {
  literalTestLandofile,
  planTestLandofile as planCompiledTestLandofile,
  planLiteralTestLandofile as planTestLandofile,
} from "../compiled-landofile.ts";
import { fileSyncEngineLayer } from "../file-sync-engine.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import * as TestLandofileServiceLayer from "./landofile-layer.ts";

const providerLandoCapabilities: ProviderCapabilities = {
  artifactBuild: true,
  artifactPull: true,
  buildSecrets: true,
  buildSsh: true,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native",
  hostReachability: "native",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: true,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "native",
  routeProvider: true,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "native",
  composeServiceFields: { supported: ["labels"] },
  providerExtensions: ["compose", "labels", "registryCredentials"],
};

const composePreservedPathCapabilities: ProviderCapabilities = {
  ...providerLandoCapabilities,
  composePreservedPaths: {
    supported: ["depends_on.*.restart", "healthcheck.start_interval"],
  },
};

const slowBindMountCapabilities: ProviderCapabilities = {
  ...providerLandoCapabilities,
  bindMountPerformance: "slow",
  fileSyncTargets: "prepared-volume",
};

const landofileFixture: LandofileShape = {
  name: "myapp",
  runtime: 4,
  services: {
    [ServiceName.make("web")]: {
      home: false,
      image: "node:lts",
      ports: [{ target: 3000, published: 3000, protocol: "tcp" }],
      environment: { NODE_ENV: "development" },
      depends_on: [{ service: "db" }],
    },
    [ServiceName.make("db")]: {
      home: false,
      image: "postgres:16",
      ports: [{ target: 5432, published: 5432, protocol: "tcp" }],
      environment: { POSTGRES_PASSWORD: "lando" },
    },
  },
};

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-app-planner-")));
  const previousCwd = process.cwd();
  try {
    process.chdir(dir);
    return await run(dir);
  } finally {
    process.chdir(previousCwd);
    await rm(dir, { recursive: true, force: true });
  }
};

const plan = (landofile: LandofileShape, providerCapabilities = providerLandoCapabilities) =>
  Effect.runPromise(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(
        Layer.mergeAll(
          PluginRegistryLayer.layer,
          fileSyncEngineLayer({ ...TestFileSyncEngine, id: "mutagen" }),
          BunFileSystem.layer,
        ),
      ),
      Effect.provideService(GlobalConfigSources, {
        env: { ...process.env },
        sources: { user: false, env: true },
      }),
    ),
  );

const planExit = (landofile: LandofileShape, providerCapabilities = providerLandoCapabilities) =>
  Effect.runPromiseExit(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer)),
    ),
  );

// Authored values reach the planner only after Landofile load has decoded them.
const compiledPlanExit = (landofile: LandofileShape) =>
  Effect.runPromiseExit(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planCompiledTestLandofile(appPlanner, landofile, providerLandoCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer)),
    ),
  );

const planWithoutFileSystem = (landofile: LandofileShape) =>
  Effect.runPromiseExit(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerLandoCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );

test("planning emits phase spans beneath AppPlanner.plan", async () => {
  // Given
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  // When
  const result = await Effect.runPromise(
    Effect.flatMap(AppPlanner, (planner) =>
      planTestLandofile(planner, landofileFixture, providerLandoCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.withTracer(tracer),
      Effect.provideService(References.TracerEnabled, true),
    ),
  );
  // Then
  expect(Object.keys(result.services)).toEqual(["web", "db"]);
  const root = spans.find((span) => span.name === "AppPlanner.plan");
  expect(root?.status._tag).toBe("Ended");
  if (root === undefined) throw new TypeError("planner root span is missing");
  expect(
    spans
      .filter(
        (span) =>
          span.name.startsWith("AppPlanner.") &&
          Option.exists(span.parent, (parent) => parent.spanId === root.spanId),
      )
      .map((span) => span.name),
  ).toEqual(["AppPlanner.resolveIdentity", "AppPlanner.assemble"]);
  const assembly = spans.find((span) => span.name === "AppPlanner.assemble");
  if (assembly === undefined) throw new TypeError("planner assembly span is missing");
  expect(
    spans
      .filter(
        (span) =>
          span.name.startsWith("AppPlanner.") &&
          Option.exists(span.parent, (parent) => parent.spanId === assembly.spanId),
      )
      .map((span) => span.name),
  ).toEqual([
    "AppPlanner.discover",
    "AppPlanner.loadComposeConfigs",
    "AppPlanner.planServices",
    "AppPlanner.applyPreparedFeatures",
    "AppPlanner.finalizeServices",
    "AppPlanner.planNetworking",
    "AppPlanner.validateServiceProbes",
    "AppPlanner.validateRouteUrls",
  ]);
  const discover = spans.find((span) => span.name === "AppPlanner.discover");
  const resolvedLandofile = spans.find((span) => span.name === "AppPlanner.resolve");
  const resolve = spans.find((span) => span.name === "AppPlanner.resolveServices");
  expect(Option.getOrUndefined(resolvedLandofile?.parent ?? Option.none())?.spanId).toBe(discover?.spanId);
  expect(Option.getOrUndefined(resolve?.parent ?? Option.none())?.spanId).toBe(resolvedLandofile?.spanId);
  expect(
    spans.some((span) => span.name === "AppPlanner.validateDependencies" && span.status._tag === "Ended"),
  ).toBe(true);
});

test("seeds gpg forwarding only when enabled", async () => {
  // Given
  const caps: ProviderCapabilities = {
    ...providerLandoCapabilities,
    agentSocket: { delivery: "bind-directory" },
  };
  // When
  const enabled = await plan({ ...landofileFixture, gpgAgent: { forward: true } }, caps);
  const disabled = await plan({ ...landofileFixture, gpgAgent: { forward: false } }, caps);
  // Then
  expect(enabled.services[ServiceName.make("web")]?.extensions["@lando/core/gpg-agent"]).toEqual({
    forward: true,
  });
  expect(disabled.services[ServiceName.make("web")]?.extensions["@lando/core/gpg-agent"]).toBeUndefined();
});

test("gpg opt-in fails planning without agentSocket", async () => {
  // Given / When
  const exit = await planExit({ ...landofileFixture, gpgAgent: { forward: true } });
  // Then
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit))
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
      _tag: "CapabilityError",
      feature: "lando.gpg-agent",
      capability: "agentSocket",
    });
});

test("seeds lando.ssh-agent with the resolved mode and records it in the plan extension", async () => {
  // Given
  const landofile = { ...landofileFixture, sshAgent: { sidecar: false, socket: "/private/agent.sock" } };
  // When
  const result = await plan(landofile, {
    ...providerLandoCapabilities,
    agentSocket: { delivery: "bind-directory" },
  });
  // Then
  expect(result.extensions["@lando/core/ssh-agent"]).toEqual({ mode: "host" });
  expect(result.services[ServiceName.make("web")]?.extensions["@lando/core/ssh-agent"]).toEqual({
    mode: "host",
  });
  expect(JSON.stringify(result)).not.toContain("/private/agent.sock");
  expect(result.services[ServiceName.make("web")]?.environment.SSH_AUTH_SOCK).toBeUndefined();
});

test("fails CapabilityError when host mode provider lacks agentSocket", async () => {
  // Given / When
  const exit = await planExit({ ...landofileFixture, sshAgent: { sidecar: false } });
  // Then
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
      _tag: "CapabilityError",
      feature: "lando.ssh-agent",
      capability: "agentSocket",
      service: "web",
      remediation: expect.stringContaining("sshAgent.sidecar"),
    });
  }
});

test("sidecar mode plans without agentSocket and retains intent", async () => {
  // Given / When
  const result = await plan(landofileFixture);
  // Then
  expect(result.extensions["@lando/core/ssh-agent"]).toEqual({ mode: "sidecar" });
  expect(result.services[ServiceName.make("web")]?.extensions["@lando/core/ssh-agent"]).toEqual({
    mode: "sidecar",
  });
});

const planWithFileSystem = (landofile: LandofileShape) =>
  Effect.runPromise(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerLandoCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );

const configLayer = (defaultProviderId: ProviderId | null) => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId, telemetry: { enabled: false } });
  const load = Effect.succeed(config);
  return Layer.succeed(
    ConfigService,
    ConfigService.of({
      load,
      get: <K extends keyof GlobalConfig>(key: K) =>
        Effect.map(load, (loadedConfig): GlobalConfig[K] => loadedConfig[key]),
    }),
  );
};

const planWithConfig = (
  landofile: LandofileShape,
  defaultProviderId: ProviderId | null,
  providerCapabilities = providerLandoCapabilities,
) =>
  Effect.runPromise(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provide(configLayer(defaultProviderId)),
    ),
  );

const appMountOnlyServiceType = makeLegacyServiceTypeFake({
  id: "appmount-only",
  toServicePlan: ({ name, appRoot, provider = ProviderId.make("lando"), metadata }) =>
    makeServicePlanFixture({
      name: ServiceName.make(name),
      type: "appmount-only",
      provider,
      artifact: { kind: "ref", ref: "appmount-only:latest" },
      environment: {},
      workingDirectory: PortablePath.make("/app"),
      mounts: [
        {
          type: "bind",
          role: "app",
          source: AbsolutePath.make(appRoot),
          target: PortablePath.make("/app"),
          readOnly: false,
          excludes: [],
          includes: [],
          realization: "passthrough",
        },
      ],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
      extensions: {},
    }),
});

const socketOnlyServiceType = makeLegacyServiceTypeFake({
  id: "socket-only",
  toServicePlan: ({ name, service, provider = ProviderId.make("lando"), metadata }) =>
    makeServicePlanFixture({
      name: ServiceName.make(name),
      type: "socket-only",
      artifact: { kind: "ref", ref: "alpine:3.22" },
      provider,
      ...(service.user === undefined ? {} : { user: service.user }),
      environment: {},
      mounts: [],
      endpoints: [
        {
          kind: "internal",
          protocol: "unix",
          socketPath: PortablePath.make("/var/run/socket-only.sock"),
          name,
        },
      ],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
      extensions: {},
    }),
});

const publishedEndpointServiceType = makeLegacyServiceTypeFake({
  id: "published-endpoint",
  toServicePlan: ({ name, provider = ProviderId.make("lando"), metadata }) =>
    makeServicePlanFixture({
      name: ServiceName.make(name),
      type: "published-endpoint",
      artifact: { kind: "ref", ref: "alpine:3.22" },
      provider,
      environment: {},
      mounts: [],
      endpoints: [{ kind: "published", protocol: "http", port: 8080, name, publication: {} }],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
      extensions: {},
    }),
});

const customPluginRegistry = {
  list: Effect.succeed([]),
  load: (pluginName: string) =>
    Effect.fail(
      new PluginLoadError({
        message: `Plugin ${pluginName} is not registered.`,
        pluginName,
        remediation: "Install or register the plugin, then retry.",
      }),
    ),
  loadServiceType: (id: string) => {
    if (id === appMountOnlyServiceType.id) return Effect.succeed(appMountOnlyServiceType);
    if (id === socketOnlyServiceType.id) return Effect.succeed(socketOnlyServiceType);
    if (id === publishedEndpointServiceType.id) return Effect.succeed(publishedEndpointServiceType);
    return Effect.fail(
      new PluginLoadError({
        message: `Service type ${id} is not registered.`,
        pluginName: id,
        remediation: "Install or register the plugin, then retry.",
      }),
    );
  },
  loadServiceFeature: (id: string, requestedBy: string) => {
    const feature = [
      appMountOnlyServiceType.testFeature,
      socketOnlyServiceType.testFeature,
      publishedEndpointServiceType.testFeature,
    ].find((candidate) => candidate.id === id);
    return feature === undefined
      ? Effect.fail(
          new PluginLoadError({
            message: `Service feature ${id} requested by ${requestedBy} is not registered.`,
            pluginName: id,
            remediation: "Install or register the plugin, then retry.",
          }),
        )
      : Effect.succeed({ definition: feature, pluginId: "test" });
  },
  loadAppFeature: (id: string) =>
    Effect.fail(
      new PluginLoadError({
        message: `App feature ${id} is not registered.`,
        pluginName: id,
        remediation: "Install or register the plugin, then retry.",
      }),
    ),
};

const followLogSourceServiceType = (required: boolean): ServiceType => ({
  id: required ? "required-follow-log-source" : "optional-follow-log-source",
  name: required ? "required-follow-log-source" : "optional-follow-log-source",
  base: "l337",
  schema: Schema.Unknown,
  resolve: (input) =>
    Effect.succeed({
      base: "l337" as const,
      normalizedConfig: input.service,
      features: [],
      logSources: [
        Schema.decodeUnknownSync(LogSource)({
          id: "worker-file",
          path: "/var/log/worker.log",
          stream: "stdout",
          strategy: "follow",
          required,
        }),
      ],
    }),
});

const registryWithServiceType = (serviceType: ServiceType) => ({
  ...customPluginRegistry,
  list: Effect.succeed([
    Schema.decodeUnknownSync(PluginManifest)({
      name: PluginName.make("@example/log-source-type"),
      version: "1.0.0",
      api: 4 as const,
      contributes: { serviceTypes: [serviceType.id] },
    }),
  ]),
  loadServiceType: (id: string) =>
    id === serviceType.id ? Effect.succeed(serviceType) : customPluginRegistry.loadServiceType(id),
});

const planWithCustomRegistry = (
  landofile: LandofileShape,
  providerCapabilities = providerLandoCapabilities,
) =>
  Effect.runPromise(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(Layer.succeed(PluginRegistry, customPluginRegistry)),
    ),
  );

const planExitWithCustomRegistry = (
  landofile: LandofileShape,
  providerCapabilities = providerLandoCapabilities,
) =>
  Effect.runPromiseExit(
    Effect.flatMap(AppPlanner, (appPlanner) =>
      planTestLandofile(appPlanner, landofile, providerCapabilities),
    ).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(Layer.succeed(PluginRegistry, customPluginRegistry)),
    ),
  );

const expectSomeFailure = <E>(exit: Exit.Exit<unknown, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) {
    throw new Error("Expected failure");
  }

  const failure = Cause.findErrorOption(exit.cause);
  expect(failure._tag).toBe("Some");
  return Option.getOrThrow(failure);
};

describe("AppPlannerLayer.layer", () => {
  test("records canonical app-root ownership on every planned app", async () => {
    // Given: an app planned from an existing canonical working directory.
    await withTempCwd(async (dir) => {
      // When: the planner resolves the app.
      const appPlan = await plan(landofileFixture);

      // Then: it carries a stable owner identity distinct from the display app id.
      expect("identity" in appPlan).toBe(true);
      if (!("identity" in appPlan) || appPlan.identity === undefined) return;
      expect(String(appPlan.identity.appRoot)).toBe(dir);
      expect(appPlan.identity.ownerKey).toMatch(/^[a-f0-9]{64}$/u);
    });
  });

  for (const setting of ["router", "scanner", "sshAgent", "globalSocket", "landofileSocket"] as const) {
    test(`uses only planning intent in the persisted cache key when ${setting} changes`, async () => {
      await withTempCwd(async (appRoot) => {
        // Given
        const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
        process.env.LANDO_USER_CACHE_ROOT = join(appRoot, "cache");
        let config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });
        let loads = 0;
        const load = Effect.sync(() => {
          loads += 1;
          return config;
        });
        const layer = AppPlannerLayer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              PluginRegistryLayer.layer,
              AppCacheService.layer,
              Layer.succeed(
                ConfigService,
                ConfigService.of({
                  load,
                  get: <K extends keyof GlobalConfig>(key: K) =>
                    Effect.map(load, (value): GlobalConfig[K] => value[key]),
                }),
              ),
              pathsServiceLayer(),
            ),
          ),
        );
        let landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: "global-plan-cache",
          runtime: 4,
          services: { web: { type: "nginx", home: false } },
        });
        const execute = () =>
          Effect.runPromise(
            Effect.flatMap(AppPlanner, (planner) =>
              planTestLandofile(planner, landofile, {
                ...providerLandoCapabilities,
                agentSocket: { delivery: "bind-directory" },
              }),
            ).pipe(Effect.provide(layer)),
          );
        try {
          await execute();
          const cachePath = appPlanCachePath(join(appRoot, "cache"), "global-plan-cache", appRoot);
          const payloadSchema = Schema.Struct({ key: Schema.String });
          const before = payloadSchema.pipe(Schema.decodeUnknownSync)(
            deserialize((await readFile(cachePath)).subarray(APP_PLAN_CACHE_HEADER_BYTES)),
          );
          config = Schema.decodeUnknownSync(GlobalConfig)({
            telemetry: { enabled: false },
            ...(setting === "router"
              ? { router: { enabled: false } }
              : setting === "scanner"
                ? { scanner: { path: "/global-ready" } }
                : setting === "sshAgent"
                  ? { sshAgent: { sidecar: false } }
                  : setting === "globalSocket"
                    ? { sshAgent: { socket: "/private/global.sock" } }
                    : {}),
          });
          if (setting === "landofileSocket")
            landofile = { ...landofile, sshAgent: { socket: "/private/app.sock" } };
          // When
          const changed = await execute();
          const cached = await execute();
          // Then
          const after = payloadSchema.pipe(Schema.decodeUnknownSync)(
            deserialize((await readFile(cachePath)).subarray(APP_PLAN_CACHE_HEADER_BYTES)),
          );
          if (setting === "globalSocket" || setting === "landofileSocket") {
            expect(after.key).toBe(before.key);
            expect(JSON.stringify(changed)).not.toContain("/private/");
          } else {
            expect(after.key).not.toBe(before.key);
          }
          if (setting === "sshAgent") {
            expect(changed.extensions["@lando/core/ssh-agent"]).toEqual({ mode: "host" });
            expect(cached.extensions["@lando/core/ssh-agent"]).toEqual({ mode: "host" });
          }
          expect(loads).toBe(3);
          expect(changed.router?.enabled).toBe(setting !== "router");
          expect(changed.services[ServiceName.make("web")]?.scanner?.path).toBe(
            setting === "scanner" ? "/global-ready" : "/",
          );
          expect(cached.router).toEqual(changed.router);
          expect(cached.services[ServiceName.make("web")]?.scanner).toEqual(
            changed.services[ServiceName.make("web")]?.scanner,
          );
        } finally {
          if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
          else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        }
      });
    });
  }

  for (const enabled of [true, false]) {
    test(`records router ${enabled} with populated routes`, async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "router-plan",
        runtime: 4,
        ...(enabled ? {} : { router: { enabled: false } }),
        services: { web: { type: "nginx", home: false } },
      });
      // When
      const appPlan = await plan(landofile);
      // Then
      expect(appPlan.router?.enabled).toBe(enabled);
      expect(appPlan.routes.length).toBeGreaterThan(0);
      expect((appPlan.requires?.globalServices ?? []).includes("traefik")).toBe(enabled);
    });
  }

  for (const scanner of [{ path: "/ready", okCodes: [204], retries: 0, timeoutMs: 7000 }, false] as const) {
    test(`records resolved scanner when authored as ${scanner === false ? "false" : "an object"}`, async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "scanner-plan",
        runtime: 4,
        services: { web: { type: "nginx", home: false, scanner } },
      });
      // When
      const appPlan = await plan(landofile);
      // Then
      expect(appPlan.services[ServiceName.make("web")]?.scanner).toEqual(
        scanner === false
          ? { enabled: false, path: "/", okCodes: [], retries: 2, timeoutMs: 20000 }
          : { enabled: true, path: "/ready", okCodes: [204], retries: 0, timeoutMs: 7000 },
      );
    });
  }

  test("reads scanner settings from service-type normalized config", async () => {
    // Given: the type contributes settings absent from the authored service.
    const serviceType: ServiceType = {
      id: "scanner-type",
      name: "scanner-type",
      base: "l337",
      schema: Schema.Unknown,
      resolve: ({ service }) =>
        Effect.succeed({
          base: "l337",
          normalizedConfig: { ...service, scanner: { path: "/type-ready", retries: 0 } },
          features: [],
        }),
    };
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "scanner-type-plan",
      runtime: 4,
      services: { worker: { type: serviceType.id, image: "alpine:3.22", home: false } },
    });
    // When
    const appPlan = await Effect.runPromise(
      Effect.flatMap(AppPlanner, (planner) =>
        planTestLandofile(planner, landofile, providerLandoCapabilities),
      ).pipe(
        Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
        Effect.provide(Layer.succeed(PluginRegistry, registryWithServiceType(serviceType))),
      ),
    );
    // Then
    expect(appPlan.services[ServiceName.make("worker")]?.scanner).toEqual({
      enabled: true,
      path: "/type-ready",
      okCodes: [],
      retries: 0,
      timeoutMs: 20000,
    });
  });

  test("uses LANDO_PROVIDER when the Landofile does not set provider", async () => {
    const previous = process.env.LANDO_PROVIDER;
    process.env.LANDO_PROVIDER = "docker";
    try {
      const appPlan = await plan(landofileFixture);
      expect(String(appPlan.provider)).toBe("docker");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      else process.env.LANDO_PROVIDER = previous;
    }
  });

  test("carries bundled service-type log sources onto the service plan", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          runtime: 4,
          services: { web: { type: "apache" } },
        }),
      );

      const web = appPlan.services[ServiceName.make("web")];
      expect(web?.logSources?.map((source) => String(source.id))).toEqual(["access", "error"]);
      expect(web?.logSources?.map((source) => source.strategy)).toEqual(["redirect", "redirect"]);
    });
  });

  test("lets user logs override service-type log source ids", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          runtime: 4,
          services: {
            web: {
              type: "apache",
              logs: [
                {
                  id: "error",
                  label: "custom app error log",
                  path: "/app/var/log/error.log",
                  stream: "stderr",
                },
              ],
            },
          },
        }),
      );

      const web = appPlan.services[ServiceName.make("web")];
      const errorSource = web?.logSources?.find((source) => String(source.id) === "error");
      expect(errorSource?.label).toBe("custom app error log");
      expect(String(errorSource?.path)).toBe("/app/var/log/error.log");
      expect(errorSource?.strategy).toBe("follow");
      expect(web?.logSources?.map((source) => String(source.id))).toEqual(["access", "error"]);
    });
  });

  test("emits redirect log build steps for bundled redirect sources (stdout + stderr)", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          runtime: 4,
          services: { web: { type: "apache" } },
        }),
      );

      const web = appPlan.services[ServiceName.make("web")];
      const buildSteps = (
        web?.extensions["@lando/core/service-features"] as
          | {
              readonly buildSteps?: ReadonlyArray<{
                readonly id: string;
                readonly phase: string;
                readonly command: unknown;
                readonly user?: string;
              }>;
            }
          | undefined
      )?.buildSteps;
      expect(buildSteps?.map(({ id }) => id)).toEqual([
        "service-lando.apache:ssl-module",
        "lando.security:local-ca-trust",
        "lando-log-redirect-mkdir:access",
        "lando-log-redirect:access",
        "lando-log-redirect:error",
      ]);
      expect(buildSteps?.slice(2)).toEqual([
        {
          id: "lando-log-redirect-mkdir:access",
          phase: "build",
          command: ["mkdir", "-p", "/usr/local/apache2/logs"],
          user: "root",
        },
        {
          id: "lando-log-redirect:access",
          phase: "build",
          command: ["ln", "-sf", "/dev/stdout", "/usr/local/apache2/logs/access_log"],
          user: "root",
        },
        {
          id: "lando-log-redirect:error",
          phase: "build",
          command: ["ln", "-sf", "/dev/stderr", "/usr/local/apache2/logs/error_log"],
          user: "root",
        },
      ]);
    });
  });

  test("keeps PHP-FPM native stderr aliases pathless without filesystem redirects", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "php-logs-app",
        runtime: 4,
        services: { appserver: { type: "php:8.2", via: "fpm" } },
      });
      // When
      const appPlan = await plan(landofile);

      // Then
      const appserver = appPlan.services[ServiceName.make("appserver")];
      expect(appserver?.logSources).toEqual([
        {
          id: LogSourceId.make("access"),
          label: "php-fpm access (shared stderr)",
          strategy: "console",
          stream: "stderr",
        },
        {
          id: LogSourceId.make("error"),
          label: "php-fpm error (shared stderr)",
          strategy: "console",
          stream: "stderr",
        },
      ]);
      const { buildSteps } = Schema.decodeUnknownSync(
        Schema.Struct({ buildSteps: Schema.Array(Schema.Struct({ id: Schema.String })) }),
      )(appserver?.extensions["@lando/core/service-features"]);
      expect(buildSteps.filter(({ id }) => id.startsWith("lando-log-redirect"))).toEqual([]);
    });
  });

  test("a Compose build normalizes into ServicePlan.artifact for a non compose service type", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "compose-build",
        runtime: 4,
        services: {
          worker: {
            type: "socket-only",
            home: false,
            build: {
              context: "./docker",
              dockerfile: "Containerfile",
              args: { NODE_ENV: "production" },
              target: "runtime",
            },
          },
        },
      });

      // When
      const appPlan = await planWithCustomRegistry(landofile);

      // Then
      expect(appPlan.services[ServiceName.make("worker")]?.artifact).toEqual({
        kind: "build",
        context: AbsolutePath.make(join(appRoot, "docker")),
        spec: PortablePath.make("Containerfile"),
        args: { NODE_ENV: "production" },
        target: "runtime",
      });
    });
  });

  test("a Compose build with dockerfile_inline carries specInline into the artifact", async () => {
    await withTempCwd(async () => {
      // Given
      const specInline = "FROM scratch\nLABEL purpose=test\n";
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "inline-compose-build",
        runtime: 4,
        services: {
          worker: {
            type: "socket-only",
            home: false,
            build: { context: ".", dockerfile_inline: specInline },
          },
        },
      });

      // When
      const appPlan = await planWithCustomRegistry(landofile);

      // Then
      const artifact = appPlan.services[ServiceName.make("worker")]?.artifact;
      expect(artifact?.kind).toBe("build");
      if (artifact?.kind === "build") expect(artifact.specInline).toBe(specInline);
    });
  });

  test("build.artifact scripts become build phase steps", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "artifact-build-scripts",
        runtime: 4,
        services: {
          worker: { type: "socket-only", home: false, build: { artifact: "install-dependencies" } },
        },
      });

      // When
      const appPlan = await planWithCustomRegistry(landofile);

      // Then
      expect(
        appPlan.services[ServiceName.make("worker")]?.extensions["@lando/core/service-features"],
      ).toMatchObject({
        buildSteps: [
          {
            id: "authored-artifact:1",
            phase: "build",
            command: ["sh", "-c", "install-dependencies"],
          },
        ],
      });
    });
  });

  test("build.artifact git sources become host acquisitions on their step", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "artifact-git-sources",
        runtime: 4,
        services: {
          worker: {
            type: "socket-only",
            home: false,
            build: {
              artifact: [
                "apt-get install -y make",
                {
                  run: "make -C /opt/tool install",
                  sources: [
                    { git: "git@github.com:acme/tool.git", ref: "v2.1.0", path: "/opt/tool" },
                    { git: "https://github.com/acme/data.git", path: "/opt/data" },
                  ],
                },
              ],
            },
          },
        },
      });

      // When
      const appPlan = await planWithCustomRegistry(landofile);

      // Then
      expect(
        appPlan.services[ServiceName.make("worker")]?.extensions["@lando/core/service-features"],
      ).toMatchObject({
        buildSteps: [
          { id: "authored-artifact:1", command: ["sh", "-c", "apt-get install -y make"] },
          {
            id: "authored-artifact:2",
            phase: "build",
            command: ["sh", "-c", "make -C /opt/tool install"],
            acquisitions: [
              {
                kind: "git",
                url: "git@github.com:acme/tool.git",
                ref: "v2.1.0",
                contextName: "authored-git-2-1",
                destination: "/opt/tool",
              },
              {
                kind: "git",
                url: "https://github.com/acme/data.git",
                contextName: "authored-git-2-2",
                destination: "/opt/data",
              },
            ],
          },
        ],
      });
    });
  });

  test.each([
    ["the same directory", "/opt/tool", ["build", "artifact", 1, "sources", 0, "path"]],
    ["a directory inside another", "/opt/tool/vendor", ["build", "artifact", 1, "sources", 0, "path"]],
  ] as const)("git sources that fill %s fail planning", async (_case, second, path) => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "overlapping-git-sources",
        runtime: 4,
        services: {
          worker: {
            type: "socket-only",
            home: false,
            build: {
              artifact: [
                { run: "true", sources: [{ git: "/srv/tool.git", path: "/opt/tool" }] },
                { run: "true", sources: [{ git: "/srv/vendor.git", path: second }] },
              ],
            },
          },
        },
      });

      // When
      const exit = await planExitWithCustomRegistry(landofile);

      // Then
      const failure = expectSomeFailure(exit);
      if (!(failure instanceof LandofileValidationError)) throw failure;
      expect(failure.issues.map((issue) => issue.path)).toEqual([["services", "worker", ...path]]);
    });
  });

  for (const phase of ["artifact", "app"] as const) {
    for (const scenario of [
      {
        // An image step inherits the service user; a bare app step keeps none and
        // runs as the command identity (project user, else the container default).
        name: "defaults the user of a bare string by phase",
        user: "node",
        scripts: "a",
        entries: [{ run: "a", user: "node", inherited: true }],
      },
      {
        name: "preserves an explicit root user on an object step",
        user: "node",
        scripts: { run: "apt-get update -y", user: "root" },
        entries: [{ run: "apt-get update -y", user: "root" }],
      },
      {
        name: "omits the user key when no user is configured",
        user: undefined,
        scripts: { run: "a" },
        entries: [{ run: "a" }],
      },
      {
        name: "preserves mixed script order and per-entry users",
        user: "node",
        scripts: ["a", { run: "b", user: "root" }, "c"],
        entries: [
          { run: "a", user: "node", inherited: true },
          { run: "b", user: "root" },
          { run: "c", user: "node", inherited: true },
        ],
      },
    ]) {
      test(`build.${phase} ${scenario.name}`, async () => {
        await withTempCwd(async () => {
          // Given
          const landofile = Schema.decodeUnknownSync(LandofileShape)({
            name: "build-step-users",
            runtime: 4,
            services: {
              worker: {
                type: "socket-only",
                home: false,
                ...(scenario.user === undefined ? {} : { user: scenario.user }),
                build: { [phase]: scenario.scripts },
              },
            },
          });

          // When
          const appPlan = await planWithCustomRegistry(landofile);

          // Then
          const extension = Schema.decodeUnknownSync(
            Schema.Struct({ buildSteps: Schema.Array(Schema.Unknown) }),
          )(appPlan.services[ServiceName.make("worker")]?.extensions["@lando/core/service-features"]);
          expect(extension.buildSteps).toStrictEqual(
            scenario.entries.map((entry, index) => ({
              id: `authored-${phase}:${index + 1}`,
              phase: phase === "artifact" ? "build" : "app",
              command: phase === "artifact" ? ["sh", "-c", entry.run] : { command: ["sh", "-c", entry.run] },
              ...("user" in entry && !(phase === "app" && "inherited" in entry) ? { user: entry.user } : {}),
            })),
          );
        });
      });
    }
  }

  test("a feature git acquisition with credentials fails planning without entering the plan", async () => {
    await withTempCwd(async () => {
      // Given a plugin feature that declares a credentialed git source
      const canary = "s3cr3t-canary";
      const feature: ServiceFeatureDefinition = {
        ...socketOnlyServiceType.testFeature,
        apply: Effect.fnUntraced(function* (ctx) {
          yield* socketOnlyServiceType.testFeature.apply(ctx);
          ctx.addBuildStep({
            id: "plugin-tool",
            phase: "build",
            command: ["sh", "-c", "make -C /opt/tool"],
            acquisitions: [
              {
                kind: "git",
                url: `https://deploy:${canary}@git.example.test/tool.git`,
                contextName: "plugin-tool",
                destination: "/opt/tool",
              },
            ],
          });
        }),
      };
      const registry = {
        ...customPluginRegistry,
        loadServiceFeature: (id: string, requestedBy: string) =>
          id === feature.id
            ? Effect.succeed({ definition: feature, pluginId: "test" })
            : customPluginRegistry.loadServiceFeature(id, requestedBy),
      };
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "feature-git-credentials",
        runtime: 4,
        services: { worker: { type: "socket-only", home: false } },
      });

      // When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      // Then planning fails, so no plan holds the locator, and the failure never repeats it
      const failure = expectSomeFailure(exit);
      expect(JSON.stringify(failure)).toContain("plugin-tool declares a source acquisition");
      expect(JSON.stringify(failure)).not.toContain(canary);
      expect(String(failure)).not.toContain(canary);
    });
  });

  test("feature-contributed build steps inherit the composed planned user", async () => {
    await withTempCwd(async () => {
      // Given
      const feature: ServiceFeatureDefinition = {
        ...socketOnlyServiceType.testFeature,
        apply: Effect.fnUntraced(function* (ctx) {
          yield* socketOnlyServiceType.testFeature.apply(ctx);
          ctx.addBuildStep({ id: "feature-build", phase: "build", command: ["sh", "-c", "a"] });
          ctx.setUser("node");
        }),
      };
      const registry = {
        ...customPluginRegistry,
        loadServiceFeature: (id: string, requestedBy: string) =>
          id === feature.id
            ? Effect.succeed({ definition: feature, pluginId: "test" })
            : customPluginRegistry.loadServiceFeature(id, requestedBy),
      };
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "feature-build-user",
        runtime: 4,
        services: { worker: { type: "socket-only", home: false, build: { artifact: "authored" } } },
      });

      // When
      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      // Then
      expect(appPlan.services[ServiceName.make("worker")]?.user).toBe("node");
      expect(
        appPlan.services[ServiceName.make("worker")]?.extensions["@lando/core/service-features"],
      ).toMatchObject({
        buildSteps: [
          { id: "feature-build", phase: "build", command: ["sh", "-c", "a"], user: "node" },
          { id: "authored-artifact:1", phase: "build", command: ["sh", "-c", "authored"], user: "node" },
        ],
      });
    });
  });

  test("build.app scripts still become app phase steps", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "app-build",
        runtime: 4,
        services: {
          web: { type: "node:lts", build: { app: ["npm ci", "npm run build"] } },
        },
      });

      // When
      const appPlan = await plan(landofile);

      // Then
      const web = appPlan.services[ServiceName.make("web")];
      const extension = web?.extensions["@lando/core/service-features"];
      expect(extension).toMatchObject({
        buildSteps: [
          // The service trusts the local root before the authored app steps run.
          { id: "lando.security:local-ca-trust", phase: "app", user: "root" },
          { id: "authored-app:1", phase: "app", command: { command: ["sh", "-c", "npm ci"] } },
          { id: "authored-app:2", phase: "app", command: { command: ["sh", "-c", "npm run build"] } },
        ],
      });
    });
  });

  test("artifact steps precede app steps when both are present", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "ordered-build-scripts",
        runtime: 4,
        services: {
          worker: {
            type: "socket-only",
            build: { artifact: ["artifact-one", "artifact-two"], app: "app-one" },
            home: false,
          },
        },
      });

      // When
      const appPlan = await planWithCustomRegistry(landofile);

      // Then
      const extension =
        appPlan.services[ServiceName.make("worker")]?.extensions["@lando/core/service-features"];
      const buildSteps =
        typeof extension === "object" &&
        extension !== null &&
        "buildSteps" in extension &&
        Array.isArray(extension.buildSteps)
          ? extension.buildSteps
          : [];
      const authoredSteps = buildSteps.filter(
        (step) =>
          typeof step === "object" &&
          step !== null &&
          "id" in step &&
          typeof step.id === "string" &&
          step.id.startsWith("authored-"),
      );
      expect(authoredSteps).toEqual([
        {
          id: "authored-artifact:1",
          phase: "build",
          command: ["sh", "-c", "artifact-one"],
        },
        {
          id: "authored-artifact:2",
          phase: "build",
          command: ["sh", "-c", "artifact-two"],
        },
        { id: "authored-app:1", phase: "app", command: { command: ["sh", "-c", "app-one"] } },
      ]);
    });
  });

  test("an authored Compose build overrides a plugin-set artifact", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "plugin-artifact",
        runtime: 4,
        services: { worker: { type: "appmount-only", home: false, build: "." } },
      });

      // When
      const appPlan = await planWithCustomRegistry(landofile);

      // Then
      expect(appPlan.services[ServiceName.make("worker")]?.artifact).toEqual({
        kind: "build",
        context: AbsolutePath.make(appRoot),
      });
    });
  });

  test("a typed service Compose build requires provider artifactBuild capability", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "typed-compose-build",
        runtime: 4,
        services: { worker: { type: "appmount-only", home: false, build: "." } },
      });

      // When
      const exit = await planExitWithCustomRegistry(landofile, {
        ...providerLandoCapabilities,
        artifactBuild: false,
      });

      // Then
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure.capability).toBe("artifactBuild");
        expect(failure.service).toBe("worker");
      }
    });
  });

  test("image plus a Compose build fails for a non-compose service type", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "conflicting-artifact-sources",
        runtime: 4,
        services: {
          worker: { type: "appmount-only", image: "alpine:3", build: { context: "." } },
        },
      });

      // When
      const exit = await planExitWithCustomRegistry(landofile);

      // Then
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure._tag).toBe("LandofileValidationError");
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
          "services.worker.build",
        ]);
      }
    });
  });

  test("raw lando accepts a Compose build without an image", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "raw-lando-compose-build",
        runtime: 4,
        services: { worker: { type: "lando", home: false, build: { context: "." } } },
      });

      // When
      const appPlan = await plan(landofile);

      // Then
      expect(appPlan.services[ServiceName.make("worker")]?.artifact).toEqual({
        kind: "build",
        context: AbsolutePath.make(appRoot),
      });
    });
  });

  test("a Dockerfile build keeps its artifact and app steps", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "dockerfile-build-steps",
        runtime: 4,
        services: {
          worker: {
            type: "lando",
            home: false,
            build: {
              dockerfile: "Dockerfile.dev",
              artifact: { run: "apk add --no-cache jq", user: "root" },
              app: ["composer install", "sh ./bin/warm-cache"],
            },
          },
        },
      });

      // When
      const appPlan = await plan(landofile);

      // Then
      const worker = appPlan.services[ServiceName.make("worker")];
      expect(worker?.artifact).toEqual({
        kind: "build",
        context: AbsolutePath.make(appRoot),
        spec: PortablePath.make("Dockerfile.dev"),
      });
      const { buildSteps } = Schema.decodeUnknownSync(
        Schema.Struct({
          buildSteps: Schema.Array(
            Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
              Schema.Record(Schema.String, Schema.Unknown),
            ]),
          ),
        }),
      )(worker?.extensions["@lando/core/service-features"]);
      expect(buildSteps.filter(({ id }) => id.startsWith("authored-"))).toEqual([
        {
          id: "authored-artifact:1",
          phase: "build",
          command: ["sh", "-c", "apk add --no-cache jq"],
          user: "root",
        },
        { id: "authored-app:1", phase: "app", command: { command: ["sh", "-c", "composer install"] } },
        { id: "authored-app:2", phase: "app", command: { command: ["sh", "-c", "sh ./bin/warm-cache"] } },
      ]);
    });
  });

  test("build.prepare steps run in a generated job the service waits for", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "prepare-steps",
        runtime: 4,
        services: {
          web: {
            type: "lando",
            image: "node:22",
            command: "node server.js",
            environment: { NODE_ENV: "development" },
            build: { artifact: ["npm install -g serve"], prepare: ["npm ci", "npm run build"] },
          },
        },
      });

      // When
      const appPlan = await plan(landofile);

      // Then
      const web = appPlan.services[ServiceName.make("web")];
      const job = appPlan.services[ServiceName.make("web-prepare")];
      if (web === undefined || job === undefined) throw new Error("Expected web and its prepare job");
      expect(job.artifact).toEqual(web.artifact);
      const imageSteps = (service: ServicePlan) => {
        const features = service.extensions["@lando/core/service-features"];
        const steps =
          Predicate.isObject(features) && Array.isArray(features.buildSteps) ? features.buildSteps : [];
        return steps.filter((step: unknown) => !Predicate.isObject(step) || step.phase !== "app");
      };
      expect(imageSteps(web).length).toBeGreaterThan(0);
      expect(imageSteps(job)).toEqual(imageSteps(web));
      expect(serviceAppMount(job)).toBeDefined();
      expect(job.mounts).toEqual(web.mounts);
      expect(job.environment).toEqual(web.environment);
      expect(job.user).toBe(web.user);
      expect(job.entrypoint).toEqual([]);
      expect(job.command?.slice(3)).toEqual(["lando-prepare", "npm ci", "npm run build"]);
      expect(job).toMatchObject({ endpoints: [], routes: [], dependsOn: [] });
      expect(web.dependsOn).toContainEqual({
        service: ServiceName.make("web-prepare"),
        condition: "service_completed_successfully",
        required: true,
      });
      expect(web.extensions[BUILD_PREPARE_EXTENSION_KEY]).toEqual({
        job: "web-prepare",
        digest: expect.any(String),
      });
    });
  });

  test("a global app runs no build.prepare job and marks the service so its start can say so", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "global",
        runtime: 4,
        services: { web: { type: "lando", image: "node:22", build: { prepare: "npm ci" } } },
      });

      // When
      const appPlan = await Effect.runPromise(
        planWithCapabilities(literalTestLandofile(landofile, appRoot), providerLandoCapabilities, {
          kind: "global",
        }).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer)),
        ),
      );

      // Then
      expect(Object.keys(appPlan.services)).toEqual(["web"]);
      expect(appPlan.services[ServiceName.make("web")]?.dependsOn).toEqual([]);
      expect(appPlan.services[ServiceName.make("web")]?.extensions[BUILD_PREPARE_NOT_RUN_EXTENSION_KEY]).toBe(
        true,
      );
    });
  });

  test("an edited build.prepare step changes the stamp on the service it prepares", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = (step: string) =>
        Schema.decodeUnknownSync(LandofileShape)({
          name: "prepare-steps",
          runtime: 4,
          services: { web: { type: "lando", image: "node:22", build: { prepare: step } } },
        });
      const stamp = async (step: string) =>
        (await plan(landofile(step))).services[ServiceName.make("web")]?.extensions[
          BUILD_PREPARE_EXTENSION_KEY
        ];

      // When
      const [first, same, edited] = await Promise.all([
        stamp("npm ci"),
        stamp("npm ci"),
        stamp("npm install"),
      ]);

      // Then
      expect(first).toEqual(same);
      expect(first).not.toEqual(edited);
    });
  });

  test("build.prepare refuses steps that run as different users", async () => {
    await withTempCwd(async () => {
      await expect(
        plan(
          Schema.decodeUnknownSync(LandofileShape)({
            name: "prepare-steps",
            runtime: 4,
            services: {
              web: {
                type: "lando",
                image: "node:22",
                build: {
                  prepare: [
                    { run: "apt-get update", user: "root" },
                    { run: "npm ci", user: "node" },
                  ],
                },
              },
            },
          }),
        ),
      ).rejects.toMatchObject({
        _tag: "LandofileValidationError",
        issues: [expect.objectContaining({ path: ["services", "web", "build", "prepare"] })],
      });
    });
  });

  test.each(["s--scratch-shop-a1b2c3", "S--scratch-shop-a1b2c3"])(
    "a user app named %s keeps its sync volume apart from the scratch app of that id",
    async (name) => {
      await withTempCwd(async () => {
        const id = "scratch-shop-a1b2c3";
        const appPlan = await plan(
          Schema.decodeUnknownSync(LandofileShape)({
            name,
            runtime: 4,
            services: { web: { type: "lando", image: "node:22" } },
          }),
          slowBindMountCapabilities,
        );
        expect(appPlan.name).toBe(name);
        expect(appPlan.fileSync.map(({ session }) => session.target)).toEqual([
          expect.objectContaining({ _tag: "volume", name: `s-${id}-web-app-mount` }),
        ]);
        expect(fileSyncVolumeName({ slug: id, kind: "scratch" }, "web", "app-mount")).toBe(
          `s--${id}-web-app-mount`,
        );
        expect(Result.isSuccess(normalizeFileSyncBundle(appPlan))).toBe(true);
      });
    },
  );

  test("a build.prepare job on an accelerated app mount shares the service's own sync session", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "prepare-steps",
        runtime: 4,
        services: { web: { type: "lando", image: "node:22", build: { prepare: "npm ci" } } },
      });

      // When
      const appPlan = await plan(landofile, slowBindMountCapabilities);

      // Then
      const web = appPlan.services[ServiceName.make("web")];
      const job = appPlan.services[ServiceName.make("web-prepare")];
      if (web === undefined || job === undefined) throw new Error("Expected web and its prepare job");
      const webMount = serviceAppMount(web);
      if (webMount === undefined) throw new Error("Expected web's app mount");
      expect(webMount).toMatchObject({ realization: "accelerated", mountKey: "app-mount" });
      expect(webMount.syncOwner).toBeUndefined();
      expect(serviceAppMount(job)).toEqual({ ...webMount, syncOwner: "web" });
      expect(appPlan.fileSync.map(({ session }) => `${session.service}/${session.mountKey}`)).toEqual([
        "web/app-mount",
      ]);
      expect(
        plannedFileSyncSessions(appPlan)?.map(({ service, volumeName }) => [service, volumeName]),
      ).toEqual([["web", fileSyncVolumeName({ slug: "prepare-steps" }, "web", "app-mount")]]);
      expect(Result.isSuccess(normalizeFileSyncBundle(appPlan))).toBe(true);
      const info = projectFileSyncPolicy(appPlan);
      const [webInfo, jobInfo] = info.services;
      if (webInfo === undefined) throw new Error("Expected web's file-sync info");
      expect(info.reason).toBe("sole-engine");
      expect(jobInfo).toEqual({ ...webInfo, service: "web-prepare" });
    });
  });

  test("build.prepare refuses a job name another service already uses", async () => {
    await withTempCwd(async () => {
      await expect(
        plan(
          Schema.decodeUnknownSync(LandofileShape)({
            name: "prepare-steps",
            runtime: 4,
            services: {
              web: { type: "lando", image: "node:22", build: { prepare: "npm ci" } },
              "web-prepare": { type: "lando", image: "alpine:3.20" },
            },
          }),
        ),
      ).rejects.toMatchObject({
        _tag: "LandofileValidationError",
        issues: [
          expect.objectContaining({
            path: ["services", "web-prepare"],
            message: expect.stringContaining("build.prepare job web-prepare"),
          }),
        ],
      });
    });
  });

  test("image plus Lando-family build scripts remains valid", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "lando-build-scripts",
        runtime: 4,
        services: {
          worker: { type: "lando", home: false, image: "alpine:3", build: { app: "echo ready" } },
        },
      });

      // When
      const appPlan = await plan(landofile);

      // Then
      expect(appPlan.services[ServiceName.make("worker")]?.artifact).toEqual({
        kind: "ref",
        ref: "alpine:3",
      });
      expect(
        appPlan.services[ServiceName.make("worker")]?.extensions["@lando/core/service-features"],
      ).toMatchObject({
        buildSteps: [
          { id: "authored-app:1", phase: "app", command: { command: ["sh", "-c", "echo ready"] } },
        ],
      });
    });
  });

  test("log redirect steps stay root when the service user is not root", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          runtime: 4,
          services: { web: { type: "apache", user: "www-data", home: false } },
        }),
      );
      const web = appPlan.services[ServiceName.make("web")];
      const buildSteps = (
        web?.extensions["@lando/core/service-features"] as
          | {
              readonly buildSteps?: ReadonlyArray<{
                readonly id: string;
                readonly user?: string;
              }>;
            }
          | undefined
      )?.buildSteps;
      const redirects = buildSteps?.filter((step) => step.id.startsWith("lando-log-redirect")) ?? [];
      expect(web?.user).toBe("www-data");
      expect(redirects.length).toBeGreaterThan(0);
      expect(redirects.every((step) => step.user === "root")).toBe(true);
    });
  });

  test("an authored access file overrides only the nginx access alias", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          services: { web: { type: "nginx", logs: [{ id: "access", path: "/tmp/team-access.log" }] } },
        }),
      );

      const web = appPlan.services[ServiceName.make("web")];
      expect(web?.logSources).toMatchObject([
        { id: "access", strategy: "follow", path: "/tmp/team-access.log" },
        { id: "error", strategy: "console", stream: "stderr" },
      ]);
    });
  });

  test("keeps nginx log redirects for an authored entrypoint", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          runtime: 4,
          services: { web: { type: "nginx", entrypoint: ["nginx", "-g", "daemon off;"] } },
        }),
      );
      const web = appPlan.services[ServiceName.make("web")];
      const buildSteps = (
        web?.extensions["@lando/core/service-features"] as
          | { readonly buildSteps?: ReadonlyArray<{ readonly id: string }> }
          | undefined
      )?.buildSteps;
      expect(buildSteps?.map(({ id }) => id)).toEqual([
        "lando.security:local-ca-trust",
        "lando-log-redirect-mkdir:access",
        "lando-log-redirect:access",
        "lando-log-redirect:error",
      ]);
    });
  });

  test("emits no redirect build steps for a service without redirect sources", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "logs-app",
          runtime: 4,
          services: {
            web: {
              type: "compose",
              image: "docker.io/library/nginx:1.27",
              home: false,
              appMount: false,
            },
          },
        }),
      );
      const web = appPlan.services[ServiceName.make("web")];
      expect(web?.extensions["@lando/core/service-features"]).toEqual({
        featureIds: ["service-lando.compose", "lando.app-mount"],
        dataTrees: [],
        buildSteps: [],
      });
    });
  });

  test("fails planning when a required follow log source needs unsupported serviceLogSources", async () => {
    await withTempCwd(async () => {
      const serviceType = followLogSourceServiceType(true);
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            Schema.decodeUnknownSync(LandofileShape)({
              name: "logs-app",
              runtime: 4,
              services: { worker: { type: serviceType.id, image: "alpine:3.22", home: false } },
            }),
            { ...providerLandoCapabilities, serviceLogSources: false },
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registryWithServiceType(serviceType))),
        ),
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure._tag).toBe("CapabilityError");
        expect(failure.service).toBe("worker");
        expect(failure.feature).toBe("required follow log source worker-file");
        expect(failure.capability).toBe("serviceLogSources");
        expect(failure.providerId).toBe("lando");
        expect(failure.remediation).toContain("strategy: redirect");
        expect(failure.remediation).toContain("serviceLogSources");
      }
    });
  });

  test("refuses a required follow log source for existing containers too", async () => {
    await withTempCwd(async () => {
      // Given a provider that cannot follow log files and a service type whose log source is required
      const serviceType = followLogSourceServiceType(true);
      const document = Schema.decodeUnknownSync(LandofileShape)({
        name: "logs-app",
        runtime: 4,
        services: { worker: { type: serviceType.id, image: "alpine:3.22", home: false } },
      });
      // When the app is planned for containers that already exist
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planWithCapabilities(
            literalTestLandofile(document),
            { ...providerLandoCapabilities, serviceLogSources: false },
            {
              purpose: "existing",
            },
          ).pipe(Effect.provideService(AppPlanner, appPlanner)),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registryWithServiceType(serviceType))),
        ),
      );
      // Then the log-source refusal stands, because planning refuses it for every purpose
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError)
        expect(failure).toMatchObject({
          _tag: "CapabilityError",
          service: "worker",
          feature: "required follow log source worker-file",
          capability: "serviceLogSources",
        });
    });
  });

  test("plans an optional follow log source on a provider that cannot read log files", async () => {
    await withTempCwd(async () => {
      const serviceType = followLogSourceServiceType(false);
      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            Schema.decodeUnknownSync(LandofileShape)({
              name: "logs-app",
              runtime: 4,
              services: { worker: { type: serviceType.id, image: "alpine:3.22", home: false } },
            }),
            { ...providerLandoCapabilities, serviceLogSources: false },
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registryWithServiceType(serviceType))),
        ),
      );

      const worker = appPlan.services[ServiceName.make("worker")];
      expect(
        worker?.logSources?.map((source) => ({ id: String(source.id), strategy: source.strategy })),
      ).toEqual([{ id: "worker-file", strategy: "follow" }]);
    });
  });

  test.each([
    ["lando base", true, "native", false, "available"],
    ["non-lando base", false, "none", false, undefined],
    ["unsupported provider", true, "none", false, "unavailable"],
    ["filter excludes eligible services", true, "none", true, undefined],
  ] as const)(
    "projects host-proxy capability from a real plan: %s",
    async (_name, eligible, reachability, filtered, availability) => {
      // Given
      await withTempCwd(async () => {
        const capabilities: ProviderCapabilities = {
          ...providerLandoCapabilities,
          hostReachability: reachability,
          hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] },
        };
        const appPlan = await plan(
          Schema.decodeUnknownSync(LandofileShape)({
            name: "host-proxy-info",
            runtime: 4,
            services: {
              ...(eligible ? { web: { type: "node:lts", base: "lando", home: false } } : {}),
              worker: { type: "compose", image: "docker.io/library/node:22", home: false },
            },
          }),
          capabilities,
        );
        const inspected: string[] = [];
        await Effect.runPromise(Effect.scoped(TestRuntimeProvider.apply(appPlan, { reconcile: true })));
        const provider = {
          ...TestRuntimeProvider,
          capabilities,
          inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) => {
            inspected.push(String(target.service));
            return TestRuntimeProvider.inspect(target);
          },
        };
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([appPlan.provider]),
          select: () => Effect.succeed(provider),
        });
        // When
        const selected = await Effect.runPromise(
          selectInfoPlan(appPlan, filtered ? [ServiceName.make("worker")] : undefined),
        );
        const result = await Effect.runPromise(
          infoForPlan(selected, appPlan).pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
        );
        // Then
        if (availability === undefined) expect(result).not.toHaveProperty("hostProxy");
        else
          expect(result.hostProxy?.runLando).toEqual({
            availability,
            ...(availability === "unavailable"
              ? { reason: "Provider hostReachability is none; host-proxy runLando is disabled." }
              : {}),
          });
        expect(inspected.sort()).toEqual(Object.keys(selected.services).sort());
      });
    },
  );

  test("records host-proxy runLando unavailable when hostReachability is none without mutating service transport", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "host-proxy-none",
          runtime: 4,
          services: { web: { type: "node:lts" } },
        }),
        { ...providerLandoCapabilities, hostReachability: "none" },
      );

      const web = appPlan.services[ServiceName.make("web")];
      expect(appPlan.extensions["@lando/core/host-proxy"]).toEqual({
        runLando: {
          availability: "unavailable",
          reason: "Provider hostReachability is none; host-proxy runLando is disabled.",
        },
      });
      expect(web?.environment.LANDO_HOST_PROXY_TOKEN).toBeUndefined();
      expect(web?.environment.LANDO_HOST_PROXY_SOCKET).toBeUndefined();
      expect(web?.mounts).not.toContainEqual(
        expect.objectContaining({ target: "/run/lando/host-proxy.sock" }),
      );
    });
  });

  test("records host-proxy runLando unavailable when the provider declares no container target", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "host-proxy-no-target",
          runtime: 4,
          services: { web: { type: "node:lts" } },
        }),
        { ...providerLandoCapabilities, hostProxy: { containerTargets: [] } },
      );

      expect(appPlan.extensions["@lando/core/host-proxy"]).toEqual({
        runLando: {
          availability: "unavailable",
          reason: "Provider declares no host-proxy Linux container target; host-proxy runLando is disabled.",
        },
      });
    });
  });

  test("uses config defaultProviderId when no Landofile or env provider is set", async () => {
    const previous = process.env.LANDO_PROVIDER;
    Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
    try {
      const appPlan = await planWithConfig(landofileFixture, ProviderId.make("docker"));
      expect(String(appPlan.provider)).toBe("docker");
    } finally {
      if (previous !== undefined) process.env.LANDO_PROVIDER = previous;
    }
  });

  test("Landofile provider wins over env and config defaults", async () => {
    const previous = process.env.LANDO_PROVIDER;
    process.env.LANDO_PROVIDER = "docker";
    try {
      const appPlan = await planWithConfig(
        { ...landofileFixture, provider: ProviderId.make("podman"), router: { enabled: false } },
        ProviderId.make("lando"),
      );
      expect(String(appPlan.provider)).toBe("podman");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      else process.env.LANDO_PROVIDER = previous;
    }
  });

  test("adds configured service hostnames to shared networking aliases", async () => {
    const appPlan = await plan({
      ...landofileFixture,
      services: {
        [ServiceName.make("mailpit")]: {
          type: "compose",
          image: "docker.io/axllent/mailpit:v1.30.1",
          home: false,
          appMount: false,
          hostnames: ["mailpit.global.internal"],
        },
      },
    });

    expect(appPlan.networking?.sharedNetworkMembership?.aliases[ServiceName.make("mailpit")]).toEqual([
      "mailpit.myapp.internal",
      "mailpit.global.internal",
    ]);
  });

  test("compose-based global service injects no LANDO_* env layer", async () => {
    const appPlan = await plan({
      name: "global",
      runtime: 4,
      services: {
        [ServiceName.make("mailpit")]: {
          type: "compose",
          image: "docker.io/axllent/mailpit:v1.30.1",
          appMount: false,
          home: false,
        },
      },
    });

    const mailpit = appPlan.services[ServiceName.make("mailpit")];
    // Host reachability is provider-capability realization applied to every
    // service, so LANDO_HOST_IP is not part of the app env layer under test.
    const landoKeys = Object.keys(mailpit?.environment ?? {}).filter(
      (key) => (key === "LANDO" || key.startsWith("LANDO_")) && key !== HOST_IP_ENV_KEY,
    );
    expect(landoKeys).toEqual([]);
    expect(mailpit?.environment[HOST_IP_ENV_KEY]).toBe(HOST_INTERNAL_ALIAS);
    expect(mailpit?.environment.LANDO_APP_KIND).toBeUndefined();
    expect(mailpit?.environment.LANDO_MAIL_HOST).toBeUndefined();
    expect(mailpit?.environment.LANDO_MAIL_PORT).toBeUndefined();
  });

  test("loads scalar and list env_file inputs with explicit environment taking precedence", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      await writeFile(join(appRoot, "base.env"), "SHARED=base\nBASE_ONLY=yes\n");
      await writeFile(join(appRoot, "override.env"), "SHARED=override\nLIST_ONLY=yes\n");
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "env-files",
        runtime: 4,
        services: {
          scalar: { image: "node:lts", home: false, env_file: "base.env" },
          list: {
            home: false,
            image: "node:lts",
            env_file: ["base.env", "override.env"],
            environment: { SHARED: "explicit" },
          },
        },
      });

      // When
      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then
      expect(appPlan.services[ServiceName.make("scalar")]?.environment).toMatchObject({
        SHARED: "base",
        BASE_ONLY: "yes",
      });
      expect(appPlan.services[ServiceName.make("list")]?.environment).toMatchObject({
        SHARED: "explicit",
        BASE_ONLY: "yes",
        LIST_ONLY: "yes",
      });
    });
  });

  test("resolves env_file relative to the discovered app root from a nested directory", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const nested = join(appRoot, "nested");
      await mkdir(nested);
      await writeFile(
        join(appRoot, ".lando.yml"),
        [
          "name: nested-env-file",
          "services:",
          "  web:",
          "    image: node:lts",
          "    home: false",
          "    env_file: values.env",
          "",
        ].join("\n"),
      );
      await writeFile(join(appRoot, "values.env"), "FROM_APP_ROOT=yes\n");
      await writeFile(join(nested, "values.env"), "FROM_NESTED=yes\n");
      process.chdir(nested);
      const landofile = await Effect.runPromise(
        Effect.flatMap(LandofileService, (service) => service.discover).pipe(
          Effect.provide(TestLandofileServiceLayer.layer),
        ),
      );

      // When
      const appPlan = await Effect.runPromise(
        planWithCapabilities(landofile, providerLandoCapabilities).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then
      expect(appPlan.root).toBe(AbsolutePath.make(appRoot));
      expect(appPlan.services[ServiceName.make("web")]?.environment.FROM_APP_ROOT).toBe("yes");
      expect(appPlan.services[ServiceName.make("web")]?.environment.FROM_NESTED).toBeUndefined();
    });
  });

  test("fails with remediation when an env file is missing", async () => {
    await withTempCwd(async () => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "missing-env-file",
        runtime: 4,
        services: { web: { image: "node:lts", env_file: "missing.env" } },
      });

      // When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (!(failure instanceof LandofileValidationError)) throw failure;
      expect(failure.issues[0]?.message).toContain("missing.env");
      expect(failure.issues[0]?.message).toContain("Create a readable env file");
    });
  });

  test("fails rather than skipping env files when FileSystem is unavailable", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "env-file-without-filesystem",
      runtime: 4,
      services: { web: { image: "node:lts", env_file: "declared.env" } },
    });

    // When
    const exit = await planWithoutFileSystem(landofile);

    // Then
    const failure = expectSomeFailure(exit);
    expect(failure).toBeInstanceOf(LandofileValidationError);
    expect(failure).toMatchObject({
      issues: [
        expect.objectContaining({ message: expect.stringContaining("FileSystem service is unavailable") }),
      ],
    });
  });

  test("applies a service env_file only to its owning service", async () => {
    await withTempCwd(async (appRoot) => {
      // Given an app credential file scoped to the application service.
      const databaseUrl = "mysql://lando:lando@db:3306/planetscale_demo";
      await writeFile(join(appRoot, ".env"), `DATABASE_URL=${databaseUrl}\n`);
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "service-scoped-env-file",
        runtime: 4,
        services: {
          app: { image: "node:lts", home: false, env_file: ".env" },
          db: { image: "mysql:8.4", home: false },
        },
      });

      // When the pure planner resolves service environments.
      const appPlan = await planWithFileSystem(landofile);

      // Then the app receives the credential and the database does not.
      expect(appPlan.services[ServiceName.make("app")]?.environment.DATABASE_URL).toBe(databaseUrl);
      expect(appPlan.services[ServiceName.make("db")]?.environment.DATABASE_URL).toBeUndefined();
    });
  });

  test("fails with source, line, and remediation when an env file is malformed", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      await writeFile(join(appRoot, "broken.env"), "VALID=yes\nBROKEN\n");
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "malformed-env-file",
        runtime: 4,
        services: { web: { image: "node:lts", env_file: "broken.env" } },
      });

      // When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (!(failure instanceof LandofileValidationError)) throw failure;
      expect(failure.issues[0]?.message).toContain(`${join(appRoot, "broken.env")}:2`);
      expect(failure.issues[0]?.message).toContain("Use KEY=VALUE entries");
    });
  });

  test("applies top-level env_file to every service below service files and explicit environment", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      await writeFile(join(appRoot, "shared.env"), "SHARED=top-first\nTOP_ONLY=yes\n");
      await writeFile(join(appRoot, "shared.local.env"), "SHARED=top-last\nTOP_LAST_ONLY=yes\n");
      await writeFile(join(appRoot, "service.env"), "SHARED=service\nSERVICE_ONLY=yes\n");
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "top-level-env-file",
        runtime: 4,
        serviceDefaults: { env_file: ["shared.env", "shared.local.env"] },
        services: {
          inherited: { image: "node:lts", home: false },
          serviceFile: { image: "node:lts", home: false, env_file: "service.env" },
          explicit: {
            home: false,
            image: "node:lts",
            env_file: "service.env",
            environment: { SHARED: "explicit" },
          },
        },
      });

      // When
      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then
      expect(appPlan.services[ServiceName.make("inherited")]?.environment).toMatchObject({
        SHARED: "top-last",
        TOP_ONLY: "yes",
        TOP_LAST_ONLY: "yes",
      });
      expect(appPlan.services[ServiceName.make("serviceFile")]?.environment).toMatchObject({
        SHARED: "service",
        TOP_ONLY: "yes",
        SERVICE_ONLY: "yes",
      });
      expect(appPlan.services[ServiceName.make("explicit")]?.environment).toMatchObject({
        SHARED: "explicit",
        TOP_ONLY: "yes",
        SERVICE_ONLY: "yes",
      });
    });
  });

  test("fails with remediation for a missing top-level env_file even when the app has no services", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "missing-top-level-env-file",
        runtime: 4,
        serviceDefaults: { env_file: "missing.env" },
      });

      // When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (planner) =>
          planTestLandofile(planner, landofile, providerLandoCapabilities),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      );

      // Then
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (!(failure instanceof LandofileValidationError)) throw failure;
      expect(failure.issues[0]?.message).toContain(join(appRoot, "missing.env"));
      expect(failure.issues[0]?.message).toContain("Create a readable env file");
    });
  });

  test("preserves canonical map and list labels without emitting empty compose extensions", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "service-labels",
      runtime: 4,
      services: {
        mapped: { image: "node:lts", home: false, labels: { "io.lando.map": "mapped" } },
        listed: { image: "node:lts", home: false, labels: ["io.lando.list=listed", "io.lando.bare"] },
        empty: { image: "node:lts", home: false },
      },
    });

    // When
    const appPlan = await plan(landofile);

    // Then
    expect(appPlan.services[ServiceName.make("mapped")]?.extensions).toMatchObject({
      compose: { labels: { "io.lando.map": "mapped" } },
    });
    expect(appPlan.services[ServiceName.make("listed")]?.extensions).toMatchObject({
      compose: { labels: { "io.lando.list": "listed", "io.lando.bare": "" } },
    });
    expect(
      appPlan.services[ServiceName.make("listed")]?.extensions["@lando/core/service-features"],
    ).toBeDefined();
    expect(appPlan.services[ServiceName.make("empty")]?.extensions.compose).toBeUndefined();
  });

  test("reuses the persisted app plan cache until planning inputs change", async () => {
    await withTempCwd(async (appRoot) => {
      const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-plan-cache-root-")));
      process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
      await writeFile(join(appRoot, "cache.env"), "ENV_FILE_VALUE=one\n");
      let featureApplyCalls = 0;
      const cachedType = makeLegacyServiceTypeFake({
        id: "cached-type",
        toServicePlan: ({ name, appRoot, provider = ProviderId.make("lando"), metadata }) => {
          return makeServicePlanFixture({
            name: ServiceName.make(name),
            type: "cached-type",
            provider,
            artifact: { kind: "ref", ref: "cached-type:latest" },
            environment: {},
            workingDirectory: PortablePath.make("/app"),
            mounts: [
              {
                type: "bind",
                role: "app",
                source: AbsolutePath.make(appRoot),
                target: PortablePath.make("/app"),
                readOnly: false,
                excludes: [],
                includes: [],
                realization: "passthrough",
              },
            ],
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
            extensions: {},
          });
        },
      });
      // Declaration also builds a fake plan; only application must be skipped on cache hits.
      const cachedFeature: ServiceFeatureDefinition = {
        ...cachedType.testFeature,
        apply: (ctx) =>
          Effect.suspend(() => {
            featureApplyCalls += 1;
            return cachedType.testFeature.apply(ctx);
          }),
      };
      const layer = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            AppCacheService.layer,
            BunFileSystem.layer,
            Layer.succeed(
              PluginRegistry,
              PluginRegistry.of({
                list: Effect.succeed([
                  Schema.decodeUnknownSync(PluginManifest)({
                    name: PluginName.make("@lando/cached"),
                    version: "1.0.0",
                    api: 4 as const,
                    contributes: { serviceTypes: ["cached-type"] },
                  }),
                ]),
                load: () => Effect.die("not needed"),
                loadServiceType: () => Effect.succeed(cachedType),
                loadServiceFeature: (id: string) =>
                  id === cachedType.testFeature.id
                    ? Effect.succeed({ definition: cachedFeature, pluginId: "test" })
                    : Effect.fail(
                        new PluginLoadError({
                          message: `Service feature ${id} is not registered.`,
                          pluginName: id,
                          remediation: "Install or register the plugin, then retry.",
                        }),
                      ),
                loadAppFeature: () => Effect.die("not used"),
              }),
            ),
            pathsServiceLayer(),
          ),
        ),
      );
      const cachedLandofile: LandofileShape = {
        name: "cached-app",
        services: {
          [ServiceName.make("web")]: { type: "cached-type", home: false, env_file: ["cache.env"] },
        },
      };

      try {
        const runPlan = (landofile: LandofileShape) =>
          Effect.runPromise(
            Effect.flatMap(AppPlanner, (planner) =>
              planTestLandofile(planner, landofile, providerLandoCapabilities),
            ).pipe(Effect.provide(layer)),
          );

        const first = await runPlan(cachedLandofile);
        expect(featureApplyCalls).toBe(1);
        const cachedBytes = await readFile(appPlanCachePath(cacheRoot, "cached-app", process.cwd()));
        const second = await runPlan(cachedLandofile);
        expect(featureApplyCalls).toBe(1);
        await writeFile(join(appRoot, "cache.env"), "ENV_FILE_VALUE=two\n");
        const changedFromFile = await runPlan(cachedLandofile);
        expect(featureApplyCalls).toBe(2);
        const changed = await runPlan({
          ...cachedLandofile,
          services: {
            [ServiceName.make("web")]: {
              type: "cached-type",
              environment: { CACHE_BUSTER: "1" },
              home: false,
            },
          },
        });

        expect(first.name).toBe("cached-app");
        expect(JSON.stringify(first)).not.toContain("LANDO_HOST_PROXY_TOKEN");
        expect(cachedBytes.toString("utf8")).not.toContain("LANDO_HOST_PROXY_TOKEN");
        expect(second.metadata.resolvedAt).toEqual(first.metadata.resolvedAt);
        expect(changedFromFile.services[ServiceName.make("web")]?.environment.ENV_FILE_VALUE).toBe("two");
        expect(changed.name).toBe("cached-app");
        expect(featureApplyCalls).toBe(3);
      } finally {
        if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
        else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test("invalidates the persisted app plan cache when top-level env_file content changes", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-plan-env-file-cache-")));
      process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
      await writeFile(join(appRoot, "cache.env"), "ENV_FILE_VALUE=one\n");
      let featureApplyCalls = 0;
      const cachedType = makeLegacyServiceTypeFake({
        id: "env-file-cache-type",
        normalizeConfig: ({ environment: _environment, ...normalizedConfig }) => normalizedConfig,
        toServicePlan: ({ name, appRoot, provider = ProviderId.make("lando"), metadata }) => {
          return makeServicePlanFixture({
            name: ServiceName.make(name),
            type: "env-file-cache-type",
            provider,
            artifact: { kind: "ref", ref: "env-file-cache-type:latest" },
            environment: {},
            workingDirectory: PortablePath.make("/app"),
            mounts: [
              {
                type: "bind",
                role: "app",
                source: AbsolutePath.make(appRoot),
                target: PortablePath.make("/app"),
                readOnly: false,
                excludes: [],
                includes: [],
                realization: "passthrough",
              },
            ],
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
            extensions: {},
          });
        },
      });
      // Keep declaration work out of the persisted-cache application counter.
      const cachedFeature: ServiceFeatureDefinition = {
        ...cachedType.testFeature,
        apply: (ctx) =>
          Effect.suspend(() => {
            featureApplyCalls += 1;
            return cachedType.testFeature.apply(ctx);
          }),
      };
      const layer = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            AppCacheService.layer,
            BunFileSystem.layer,
            Layer.succeed(
              PluginRegistry,
              PluginRegistry.of({
                list: Effect.succeed([
                  Schema.decodeUnknownSync(PluginManifest)({
                    name: PluginName.make("@lando/env-file-cache"),
                    version: "1.0.0",
                    api: 4 as const,
                    contributes: { serviceTypes: ["env-file-cache-type"] },
                  }),
                ]),
                load: () => Effect.die("not needed"),
                loadServiceType: () => Effect.succeed(cachedType),
                loadServiceFeature: (id: string) =>
                  id === cachedType.testFeature.id
                    ? Effect.succeed({ definition: cachedFeature, pluginId: "test" })
                    : Effect.fail(
                        new PluginLoadError({
                          message: `Service feature ${id} is not registered.`,
                          pluginName: id,
                          remediation: "Install or register the plugin, then retry.",
                        }),
                      ),
                loadAppFeature: () => Effect.die("not used"),
              }),
            ),
            pathsServiceLayer(),
          ),
        ),
      );
      const landofile: LandofileShape = {
        name: "env-file-cache-app",
        serviceDefaults: { env_file: ["cache.env"] },
        services: { [ServiceName.make("web")]: { type: "env-file-cache-type", home: false } },
      };

      try {
        const runPlan = () =>
          Effect.runPromise(
            Effect.flatMap(AppPlanner, (planner) =>
              planTestLandofile(planner, landofile, providerLandoCapabilities),
            ).pipe(Effect.provide(layer)),
          );

        // When
        await runPlan();

        // Then
        expect(featureApplyCalls).toBe(1);

        // When
        await runPlan();

        // Then
        expect(featureApplyCalls).toBe(1);

        // When
        await writeFile(join(appRoot, "cache.env"), "ENV_FILE_VALUE=two\n");
        await runPlan();

        // Then
        expect(featureApplyCalls).toBe(2);
      } finally {
        if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
        else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test("marks routed apps as requiring the global traefik service", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(landofileFixture);

      expect(appPlan.routes).not.toEqual([]);
      expect(appPlan.routes[0]?.backend).toEqual({
        service: ServiceName.make("web"),
        protocol: "http",
        port: 3000,
      });
      expect(appPlan.requires?.globalServices).toEqual(["traefik"]);
    });
  });

  test("resolves an authored service route against its named endpoint", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "myapp",
          runtime: 4,
          services: {
            web: {
              type: "node:lts",
              routes: [
                { hostname: "custom.example.test", scheme: "both", endpoint: "web", pathPrefix: "/api" },
              ],
            },
          },
        }),
      );

      // `both` binds once per scheme, HTTP first.
      expect(appPlan.routes).toEqual(
        (["http", "https"] as const).map((scheme) => ({
          hostname: "custom.example.test",
          priority: 65_543,
          scheme,
          service: ServiceName.make("web"),
          endpoint: "web",
          pathPrefix: "/api",
          backend: { service: ServiceName.make("web"), protocol: "http", port: 3000 },
        })),
      );
      expect(appPlan.services[ServiceName.make("web")]?.routes).toEqual([{ index: 0 }, { index: 1 }]);
    });
  });

  test("emits one canonical route for the explicit primary among multiple HTTP endpoints", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "myapp",
          runtime: 4,
          services: {
            web: {
              type: "compose",
              image: "nginx:1.27",
              home: false,
              appMount: false,
              endpoints: [
                { kind: "internal", name: "admin", protocol: "http", port: 8081 },
                { kind: "internal", name: "primary", protocol: "http", port: 8080, primary: true },
              ],
            },
          },
        }),
      );

      expect(appPlan.routes).toHaveLength(1);
      expect(appPlan.routes[0]).toMatchObject({
        hostname: "web.myapp.lndo.site",
        endpoint: "primary",
        backend: { service: ServiceName.make("web"), protocol: "http", port: 8080 },
      });
    });
  });

  test("fails planning when a service declares duplicate endpoint names", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "myapp",
          runtime: 4,
          services: {
            web: {
              type: "compose",
              image: "nginx:1.27",
              appMount: false,
              home: false,
              endpoints: [
                { kind: "internal", name: "web", protocol: "http", port: 8080 },
                { kind: "internal", name: "web", protocol: "http", port: 8081 },
              ],
            },
          },
        }),
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
          "services.web.endpoints",
        ]);
      }
    });
  });

  test("plans routed apps without shared networking when the router is disabled", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        { ...landofileFixture, router: { enabled: false } },
        { ...providerLandoCapabilities, sharedCrossAppNetwork: false },
      );
      expect(appPlan.router?.enabled).toBe(false);
      expect(appPlan.routes.length).toBeGreaterThan(0);
    });
  });

  test("fails routed planning when shared cross-app networking is unavailable", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(landofileFixture, {
        ...providerLandoCapabilities,
        sharedCrossAppNetwork: false,
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure.feature).toBe("routes");
        expect(failure.capability).toBe("sharedCrossAppNetwork");
      }
    });
  });

  test("omits global service requirements when the plan has no routes", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("worker")]: {
            image: "node:lts",
            ports: [],
            endpoints: [],
            home: false,
          },
        },
      });

      expect(appPlan.routes).toEqual([]);
      expect(appPlan.requires).toBeUndefined();
    });
  });

  test("loads manifest app-features, mutates selected drafts, and aggregates required global services", async () => {
    await withTempCwd(async () => {
      const featureDefinition: AppFeatureDefinition = {
        id: "test.smtp",
        priority: 100,
        activatedBy: { services: { type: "appmount-only" } },
        selectors: { types: ["appmount-only"] },
        requires: { globalServices: ["mailpit"] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addEnv("MAIL_HOST", "mailpit.global.internal"));
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/app-feature"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { appFeatures: ["test.smtp"] },
          }),
        ]),
        loadAppFeature: (id: string) =>
          id === "test.smtp"
            ? Effect.succeed({ definition: featureDefinition, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: "appmount-only", home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      expect(appPlan.services[ServiceName.make("web")]?.environment.MAIL_HOST).toBe(
        "mailpit.global.internal",
      );
      expect(appPlan.requires?.globalServices).toEqual(["mailpit"]);
    });
  });

  test("fails with CapabilityError when an activated app feature requires an unsupported provider capability", async () => {
    await withTempCwd(async () => {
      const featureDefinition: AppFeatureDefinition = {
        id: "test.needs-shared-network",
        priority: 100,
        activatedBy: { services: { type: "appmount-only" } },
        selectors: { types: ["appmount-only"] },
        requires: { providerCapabilities: ["sharedCrossAppNetwork"] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addEnv("NEEDS_SHARED", "1"));
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/app-feature-caps"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { appFeatures: [featureDefinition.id] },
          }),
        ]),
        loadAppFeature: (id: string) =>
          id === featureDefinition.id
            ? Effect.succeed({ definition: featureDefinition, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const exit = await Effect.runPromiseExit(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: "appmount-only", home: false } },
            },
            { ...providerLandoCapabilities, sharedCrossAppNetwork: false },
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure.capability).toBe("sharedCrossAppNetwork");
        expect(failure.feature).toBe("test.needs-shared-network");
      }
    });
  });

  test("passes resolved service feature ids into app-feature activation", async () => {
    await withTempCwd(async () => {
      const serviceFeature: ServiceFeatureDefinition = {
        id: "test.service-feature",
        priority: 100,
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.setArtifact({ kind: "ref", ref: "alpine:3.22" });
            ctx.addEnv("SERVICE_FEATURE_COMPOSED", "1");
          }),
      };
      const serviceType: ServiceType = {
        id: "feature-backed",
        name: "feature-backed",
        base: "l337",
        schema: Schema.Unknown,
        resolve: (input) =>
          Effect.succeed({
            base: "l337" as const,
            normalizedConfig: input.service,
            features: [{ id: "test.service-feature" }],
          }),
      };
      const featureDefinition: AppFeatureDefinition = {
        id: "test.feature-aware",
        priority: 100,
        activatedBy: { services: { hasFeature: "test.service-feature" } },
        selectors: { hasFeature: ["test.service-feature"] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addEnv("FEATURE_AWARE", "1"));
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/feature-aware"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { serviceTypes: [serviceType.id], appFeatures: [featureDefinition.id] },
          }),
        ]),
        loadServiceType: (id: string) =>
          id === serviceType.id
            ? Effect.succeed(serviceType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) =>
          id === serviceFeature.id
            ? Effect.succeed({ definition: serviceFeature, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadAppFeature: (id: string) =>
          id === featureDefinition.id
            ? Effect.succeed({ definition: featureDefinition, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: serviceType.id, home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      expect(appPlan.services[ServiceName.make("web")]?.environment.SERVICE_FEATURE_COMPOSED).toBe("1");
      expect(appPlan.services[ServiceName.make("web")]?.environment.FEATURE_AWARE).toBe("1");
    });
  });

  test("preserves existing service-feature build steps when app-features add build steps", async () => {
    await withTempCwd(async () => {
      const buildStepServiceType = makeLegacyServiceTypeFake({
        id: "build-step-backed",
        toServicePlan: ({ name, provider = ProviderId.make("lando"), metadata }) =>
          makeServicePlanFixture({
            name: ServiceName.make(name),
            type: "build-step-backed",
            artifact: { kind: "ref", ref: "alpine:3.22" },
            provider,
            environment: {},
            mounts: [],
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
            extensions: {
              "@lando/core/service-features": {
                source: "service-feature",
                buildSteps: [{ id: "base-install", phase: "build", command: ["bun", "install"] }],
              },
            },
          }),
      });
      const featureDefinition: AppFeatureDefinition = {
        id: "test.add-build-step",
        priority: 100,
        selectors: { types: [buildStepServiceType.id] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) =>
              service.addBuildStep({
                id: "app-feature-build",
                phase: "postbuild",
                command: ["bun", "run", "build"],
                dependsOn: ["base-install"],
              }),
            );
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/build-steps"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { serviceTypes: [buildStepServiceType.id], appFeatures: [featureDefinition.id] },
          }),
        ]),
        loadServiceType: (id: string) =>
          id === buildStepServiceType.id
            ? Effect.succeed(buildStepServiceType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) =>
          id === buildStepServiceType.testFeature.id
            ? Effect.succeed({ definition: buildStepServiceType.testFeature, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadAppFeature: (id: string) =>
          id === featureDefinition.id
            ? Effect.succeed({ definition: featureDefinition, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: buildStepServiceType.id, home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      expect(appPlan.services[ServiceName.make("web")]?.extensions["@lando/core/service-features"]).toEqual({
        source: "service-feature",
        dataTrees: [],
        featureIds: ["build-step-backed.test-plan"],
        buildSteps: [
          { id: "base-install", phase: "build", command: ["bun", "install"] },
          {
            id: "app-feature-build",
            phase: "postbuild",
            command: ["bun", "run", "build"],
            dependsOn: ["base-install"],
          },
        ],
      });
    });
  });

  test("deduplicates manifest app-feature ids before applying", async () => {
    await withTempCwd(async () => {
      let applyCalls = 0;
      const featureDefinition: AppFeatureDefinition = {
        id: "test.once",
        priority: 100,
        selectors: { types: ["appmount-only"] },
        apply: (ctx) =>
          Effect.sync(() => {
            applyCalls += 1;
            ctx.forEachMutable((service) => service.addEnv("ONCE", "1"));
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/app-feature-a"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { appFeatures: [featureDefinition.id, featureDefinition.id] },
          }),
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/app-feature-b"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { appFeatures: [featureDefinition.id] },
          }),
        ]),
        loadAppFeature: (id: string) =>
          id === featureDefinition.id
            ? Effect.succeed({ definition: featureDefinition, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: "appmount-only", home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      expect(appPlan.services[ServiceName.make("web")]?.environment.ONCE).toBe("1");
      expect(applyCalls).toBe(1);
    });
  });

  test("inactive manifest app-features do not mutate services or add global requirements", async () => {
    await withTempCwd(async () => {
      const featureDefinition: AppFeatureDefinition = {
        id: "test.php-only",
        priority: 100,
        activatedBy: { services: { type: "php" } },
        selectors: { types: ["appmount-only"] },
        requires: { globalServices: ["mailpit"] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addEnv("MAIL_HOST", "mailpit.global.internal"));
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/app-feature"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { appFeatures: ["test.php-only"] },
          }),
        ]),
        loadAppFeature: (id: string) =>
          id === "test.php-only"
            ? Effect.succeed({ definition: featureDefinition, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: "appmount-only", home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      expect(appPlan.services[ServiceName.make("web")]?.environment.MAIL_HOST).toBeUndefined();
      expect(appPlan.requires).toBeUndefined();
    });
  });

  test("applyAuthoredDependencies defaults condition to service_started and required to true", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "authored-dependencies",
      runtime: 4,
      services: {
        web: { type: "appmount-only", home: false, depends_on: ["db"] },
        db: { type: "appmount-only", home: false },
      },
    });

    // When
    const appPlan = await planWithCustomRegistry(landofile);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.dependsOn).toEqual([
      { service: ServiceName.make("db"), condition: "service_started", required: true },
    ]);
  });

  test("mergeComposeExtension preserves an explicit restart: false on the compose extension", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "authored-dependency-restart",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { db: { condition: "service_started", restart: false } },
        },
        db: { type: "appmount-only", home: false },
      },
    });

    // When
    const appPlan = await planWithCustomRegistry(landofile, composePreservedPathCapabilities);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.extensions.compose).toMatchObject({
      depends_on: { db: { restart: false } },
    });
  });

  test("plans a Node and Postgres Landofile into a schema-valid AppPlan", async () => {
    await withTempCwd(async (appRoot) => {
      const appPlan = await plan(landofileFixture);

      const encoded = Schema.encodeSync(AppPlan)(appPlan);
      expect(Schema.decodeUnknownResult(AppPlan)(encoded)._tag).toBe("Success");
      expect(appPlan.provider).toBe(ProviderId.make("lando"));
      expect(Object.keys(appPlan.services).sort()).toEqual(["db", "web"]);

      const web = appPlan.services[ServiceName.make("web")];
      const db = appPlan.services[ServiceName.make("db")];

      expect(web?.type).toBe("node:lts");
      expect(web?.artifact).toEqual({ kind: "ref", ref: "node:lts" });
      expect(web?.environment).toMatchObject({ NODE_ENV: "development" });
      expect(String(web?.workingDirectory)).toBe("/app");
      expect(serviceAppMount(web ?? { mounts: [] })).toMatchObject({
        source: appRoot,
        target: "/app",
        readOnly: false,
        realization: "passthrough",
      });
      // The default HTTPS route makes the service trust the local root, which is its only other bind.
      expect(
        web?.mounts.filter(
          (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
        ),
      ).toEqual([
        expect.objectContaining({
          type: "bind",
          origin: "derived",
          target: "/etc/lando/certs/lando-local-ca.pem",
        }),
      ]);
      expect(web?.endpoints).toEqual([
        {
          kind: "internal",
          port: 3000,
          protocol: "http",
          primary: true,
          name: "web",
          scan: { path: "/", okCodes: [] },
        },
        {
          kind: "published",
          port: 3000,
          protocol: "http",
          primary: true,
          name: "web",
          publication: { hostPort: 3000 },
          scan: { path: "/", okCodes: [] },
        },
      ]);
      expect(web?.dependsOn).toEqual([
        { service: ServiceName.make("db"), condition: "service_started", required: true },
      ]);

      expect(db?.type).toBe("postgres");
      expect(db?.artifact).toEqual({ kind: "ref", ref: "postgres:16" });
      expect(db?.environment.POSTGRES_USER).toBe("lando");
      expect(db?.environment.POSTGRES_DB).toBe("myapp");
      expect(db?.environment.POSTGRES_PASSWORD).toBe("lando");
      expect(db?.endpoints).toEqual([
        { kind: "internal", port: 5432, protocol: "tcp", primary: true, name: "db" },
        {
          kind: "published",
          port: 5432,
          protocol: "tcp",
          primary: true,
          name: "db",
          publication: { hostPort: 5432 },
        },
      ]);
      expect(
        db?.mounts
          .filter((mount) => mount.type === "volume")
          .find((mount) => mount.target === "/var/lib/postgresql/data")?.target,
      ).toBe(PortablePath.make("/var/lib/postgresql/data"));
    });
  });

  test("plans a compose service publishing several ports without duplicate endpoint names", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("proxy")]: {
            type: "compose",
            image: "traefik:v3.3",
            home: false,
            ports: [
              { target: 80, protocol: "tcp" },
              { target: 443, protocol: "tcp" },
              { target: 8080, protocol: "tcp" },
            ],
          },
        },
      });

      const proxy = appPlan.services[ServiceName.make("proxy")];
      expect(proxy?.endpoints).toEqual([
        { kind: "published", port: 80, protocol: "tcp", publication: {} },
        { kind: "published", port: 443, protocol: "tcp", publication: {} },
        { kind: "published", port: 8080, protocol: "tcp", publication: {} },
      ]);
    });
  });

  test("resolves type: node:22 and image: node:22-alpine to the node:22 ServiceType", async () => {
    await withTempCwd(async (appRoot) => {
      const appPlan = await plan({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: { type: "node:22" },
          [ServiceName.make("worker")]: { image: "node:22-alpine", home: false },
        },
      });

      const web = appPlan.services[ServiceName.make("web")];
      const worker = appPlan.services[ServiceName.make("worker")];

      expect(web?.type).toBe("node:22");
      expect(web?.artifact).toEqual({ kind: "ref", ref: "node:22" });
      expect(String(web?.workingDirectory)).toBe("/app");
      expect(serviceAppMount(web ?? { mounts: [] })).toMatchObject({
        source: appRoot,
        target: "/app",
        readOnly: false,
        realization: "passthrough",
      });
      // The default HTTPS route mounts the local CA bind, and stock Node delivers its package-cache preload inline.
      expect(
        web?.mounts.filter(
          (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
        ),
      ).toEqual([
        expect.objectContaining({
          type: "bind",
          origin: "derived",
          target: "/etc/lando/certs/lando-local-ca.pem",
        }),
        expect.objectContaining({
          type: "inline",
          origin: "service",
          target: "/usr/local/lib/lando/node-package-cache.cjs",
          readOnly: true,
        }),
      ]);

      expect(worker?.type).toBe("node:22");
      expect(worker?.artifact).toEqual({ kind: "ref", ref: "node:22-alpine" });
    });
  });

  test("infers bare Node from packageRoot project files and emits content-free provenance", async () => {
    await withTempCwd(async (appRoot) => {
      await mkdir(join(appRoot, "apps", "web"), { recursive: true });
      await writeFile(join(appRoot, "apps", "web", ".nvmrc"), "22.11.0\n");
      await writeFile(
        join(appRoot, "apps", "web", "package.json"),
        JSON.stringify({ engines: { node: "22.11.0" } }),
      );

      const appPlan = await planWithFileSystem({
        name: "node-inference",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: { type: "node", packageRoot: "apps/web" },
        },
      });
      const web = appPlan.services[ServiceName.make("web")];

      expect(web?.type).toBe("node:22.11.0");
      expect(web?.artifact).toEqual({ kind: "ref", ref: "node:22.11.0" });
      expect(web?.provenance).toMatchObject({
        node: {
          sourcePath: "apps/web/.nvmrc",
          normalizedConstraint: "22.11.0",
          artifact: "node:22.11.0",
        },
      });
      expect(JSON.stringify(web?.provenance)).not.toContain("engines");
    });
  });

  test("infers bare Node from the root manifest when packageRoot is ./", async () => {
    await withTempCwd(async (appRoot) => {
      await writeFile(join(appRoot, "package.json"), JSON.stringify({ engines: { node: "22" } }));

      const plan = await planWithFileSystem({
        name: "node-root-alias",
        runtime: 4,
        services: { [ServiceName.make("web")]: { type: "node", packageRoot: "./" } },
      });

      expect(plan.services[ServiceName.make("web")]?.type).toBe("node:22");
      expect(plan.services[ServiceName.make("web")]?.provenance?.node).toMatchObject({
        sourcePath: "package.json",
        normalizedConstraint: "22",
      });
    });
  });

  test("skips project files for a catalog Node type that owns its toolchain", async () => {
    await withTempCwd(async (appRoot) => {
      await writeFile(join(appRoot, "package.json"), "{ not valid json");

      const appPlan = await planWithFileSystem({
        name: "node-custom-image",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: { type: "node:22", image: "node:22-alpine" },
        },
      });
      const web = appPlan.services[ServiceName.make("web")];

      expect(web?.artifact).toEqual({ kind: "ref", ref: "node:22-alpine" });
      expect(web?.provenance).toMatchObject({ node: { artifact: "node:22", files: [] } });
      expect(web?.provenance?.node).not.toHaveProperty("packageManager");
    });
  });

  test("reads a nested manifest for an explicit Node type without letting it change the runtime", async () => {
    await withTempCwd(async (appRoot) => {
      await mkdir(join(appRoot, "apps", "web"), { recursive: true });
      await writeFile(join(appRoot, "apps", "web", ".nvmrc"), "18\n");
      await writeFile(
        join(appRoot, "apps", "web", "package.json"),
        JSON.stringify({ engines: { node: "18" }, packageManager: "pnpm@9.15.0" }),
      );

      const appPlan = await planWithFileSystem({
        name: "node-explicit-manifest",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: { type: "node:22", packageRoot: "apps/web" },
        },
      });
      const web = appPlan.services[ServiceName.make("web")];

      expect(web?.type).toBe("node:22");
      expect(web?.artifact).toEqual({ kind: "ref", ref: "node:22" });
      expect(web?.provenance).toMatchObject({
        node: {
          artifact: "node:22",
          packageManager: {
            name: "pnpm",
            version: "9.15.0",
            sourcePath: "apps/web/package.json",
            sourceField: "packageManager",
          },
        },
      });
      expect(web?.provenance?.node).not.toHaveProperty("sourcePath");
    });
  });

  test("tracks present and absent Node inference candidates in a nested package cache", async () => {
    await withTempCwd(async (appRoot) => {
      const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-node-inference-cache-")));
      process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
      const packageRoot = join(appRoot, "apps", "web");
      await mkdir(packageRoot, { recursive: true });
      const nvmrcPath = join(packageRoot, ".nvmrc");
      const packageJsonPath = join(packageRoot, "package.json");
      await writeFile(nvmrcPath, "22.11.0\n");
      const landofile: LandofileShape = {
        name: "node-inference-cache",
        runtime: 4,
        services: { [ServiceName.make("web")]: { type: "node", packageRoot: "apps/web" } },
      };
      const layer = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            AppCacheService.layer,
            BunFileSystem.layer,
            PluginRegistryLayer.layer,
            pathsServiceLayer(),
          ),
        ),
      );
      const runPlan = () =>
        Effect.runPromise(
          Effect.flatMap(AppPlanner, (planner) =>
            planTestLandofile(planner, landofile, providerLandoCapabilities),
          ).pipe(Effect.provide(layer)),
        );

      try {
        const initial = await runPlan();
        expect(initial.services[ServiceName.make("web")]?.type).toBe("node:22.11.0");
        expect(await runPlan()).toEqual(initial);
        await writeFile(nvmrcPath, "22.12.0\n");
        const changedPin = await runPlan();
        expect(changedPin.services[ServiceName.make("web")]?.type).toBe("node:22.12.0");
        await writeFile(packageJsonPath, JSON.stringify({ engines: { node: "22" } }));
        const createdPackage = await runPlan();
        expect(createdPackage.services[ServiceName.make("web")]?.provenance).not.toEqual(
          changedPin.services[ServiceName.make("web")]?.provenance,
        );
        await writeFile(packageJsonPath, JSON.stringify({ engines: { node: ">=22 <23" } }));
        const changedPackage = await runPlan();
        expect(changedPackage.services[ServiceName.make("web")]?.provenance).not.toEqual(
          createdPackage.services[ServiceName.make("web")]?.provenance,
        );
        await rm(nvmrcPath);
        expect((await runPlan()).services[ServiceName.make("web")]?.type).toBe("node:22");
        await writeFile(nvmrcPath, "22.11.0\n");
        expect((await runPlan()).services[ServiceName.make("web")]?.type).toBe("node:22.11.0");
        await rm(packageJsonPath);
        expect((await runPlan()).services[ServiceName.make("web")]?.provenance).toEqual(
          initial.services[ServiceName.make("web")]?.provenance,
        );
      } finally {
        if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
        else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test.each([
    [
      { type: "node:22.11.0" },
      /Unsupported service type node:22\.11\.0 for service web\. Supported alternatives: node:22, node:24, node:26, node:lts\./,
    ],
    [{ type: "node", image: "node:22" }, /cannot combine bare type: node inference with image/i],
    [
      { type: "node", build: { context: "." } },
      /cannot combine bare type: node inference with a Compose build/i,
    ],
    [{ type: "node:22", image: "node:22-alpine", packageRoot: "apps/web" }, /owns its toolchain/i],
    [{ type: "node:22", image: "node:22-alpine", packageCache: false }, /owns its toolchain/i],
    [{ type: "php:8.3", packageRoot: "apps/web" }, /packageRoot only with a Node service type/i],
    [{ type: "php:8.3", packageCache: false }, /packageCache only with a Node service type/i],
    [{ type: "node", packageRoot: "missing" }, /directory does not exist/i],
    [{ type: "node", packageRoot: "../outside" }, /escapes the app root/i],
  ] satisfies ReadonlyArray<readonly [ServiceConfig, RegExp]>)(
    "rejects contradictory or unrelated Node inference config",
    async (service, pattern) => {
      await withTempCwd(async () => {
        const failure = await planWithFileSystem({
          name: "node-invalid",
          runtime: 4,
          services: { [ServiceName.make("web")]: service },
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(failure).toBeDefined();
        expect(failure).toBeInstanceOf(LandofileValidationError);
        if (!(failure instanceof LandofileValidationError)) throw failure;
        expect(failure.issues[0]?.message).toMatch(pattern);
        if (service.type === "node:22.11.0")
          expect(failure.issues[0]?.path).toEqual(["services", "web", "type"]);
      });
    },
  );

  test("rejects oversized Node inference inputs", async () => {
    await withTempCwd(async (appRoot) => {
      await writeFile(join(appRoot, ".nvmrc"), "2".repeat(1_048_577));
      const failure = await planWithFileSystem({
        name: "node-oversized",
        runtime: 4,
        services: { [ServiceName.make("web")]: { type: "node" } },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );

      expect(failure).toMatchObject({
        _tag: "LandofileValidationError",
        issues: [
          expect.objectContaining({ message: expect.stringMatching(/exceeds the 1048576-byte read limit/i) }),
        ],
      });
    });
  });

  test("rejects symbolic links used as Node inference inputs", async () => {
    await withTempCwd(async (appRoot) => {
      await writeFile(join(appRoot, "node-version"), "22.11.0\n");
      await symlink(join(appRoot, "node-version"), join(appRoot, ".nvmrc"));
      const failure = await planWithFileSystem({
        name: "node-symlink",
        runtime: 4,
        services: { [ServiceName.make("web")]: { type: "node" } },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );

      expect(failure).toMatchObject({
        _tag: "LandofileValidationError",
        issues: [expect.objectContaining({ message: expect.stringMatching(/\.nvmrc is a symbolic link/i) })],
      });
    });
  });

  test("marks slow provider app mounts as accelerated without a mirror bind", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        {
          ...landofileFixture,
          services: { [ServiceName.make("web")]: { type: "compose", image: "alpine", home: false } },
        },
        slowBindMountCapabilities,
      );
      const web = appPlan.services[ServiceName.make("web")];

      expect(serviceAppMount(web ?? { mounts: [] })?.realization).toBe("accelerated");
      expect(serviceAppMount(web ?? { mounts: [] })).toMatchObject({
        source: process.cwd(),
        target: "/app",
        readOnly: false,
        realization: "accelerated",
      });
      expect(
        web?.mounts.filter(
          (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
        ),
      ).toEqual([]);
      expect(web?.mounts.filter((mount) => mount.type === "volume")).toEqual([]);
    });
  });

  test("emits one mutagen FileSyncPlan entry per service with an accelerated appMount", async () => {
    await withTempCwd(async (dir) => {
      const appPlan = await plan(landofileFixture, slowBindMountCapabilities);

      expect(appPlan.fileSync).toHaveLength(1);
      expect(appPlan.fileSync.every((entry) => entry.engineId === "mutagen")).toBe(true);
      expect(
        appPlan.fileSync.map((entry) => `${entry.session.service}:${entry.session.mountKey}`).sort(),
      ).toEqual(["web:app-mount"]);

      const webEntry = appPlan.fileSync.find((entry) => entry.session.service === ServiceName.make("web"));
      expect(webEntry).toBeDefined();
      expect(webEntry?.session.app).toEqual({
        kind: "user",
        id: appPlan.id,
        root: AbsolutePath.make(dir),
      });
      expect(webEntry?.session.mountKey).toBe("app-mount");
      expect(webEntry?.session.source).toBe(AbsolutePath.make(dir));
      expect(webEntry?.session.mode).toBe("two-way-safe");
      expect(webEntry?.session.target).toEqual({
        _tag: "volume",
        name: "myapp-web-app-mount",
        path: PortablePath.make("/app"),
      });
    });
  });

  test("emits an empty FileSyncPlan list on native bind-mount providers", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(landofileFixture, providerLandoCapabilities);
      expect(appPlan.fileSync).toEqual([]);
    });
  });

  test("keeps an opted-out slow-provider app mount ordinary without a session key", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        {
          ...landofileFixture,
          services: {
            [ServiceName.make("web")]: {
              image: "node:lts",
              home: false,
              appMount: { target: "/app", accelerate: false },
            },
          },
        },
        slowBindMountCapabilities,
      );
      expect(appPlan.fileSync).toEqual([]);
      expect(serviceAppMount(appPlan.services[ServiceName.make("web")] ?? { mounts: [] })).toMatchObject({
        realization: "passthrough",
        excludes: ["node_modules"],
      });
      expect(
        serviceAppMount(appPlan.services[ServiceName.make("web")] ?? { mounts: [] })?.mountKey,
      ).toBeUndefined();
    });
  });

  test("resolves the file-sync engine id once per plan for all slow bind-mount services", async () => {
    await withTempCwd(async () => {
      let fileSyncEngineIdReads = 0;
      const serviceType = makeLegacyServiceTypeFake({
        id: "accelerated-appmount",
        toServicePlan: ({ name, appRoot, provider = ProviderId.make("lando"), metadata }) =>
          makeServicePlanFixture({
            name: ServiceName.make(name),
            type: "accelerated-appmount",
            provider,
            artifact: { kind: "ref", ref: "accelerated-appmount:latest" },
            environment: {},
            workingDirectory: PortablePath.make("/app"),
            mounts: [
              {
                type: "bind",
                role: "app",
                source: AbsolutePath.make(appRoot),
                target: PortablePath.make("/app"),
                readOnly: false,
                excludes: [],
                includes: [],
                realization: "passthrough",
              },
            ],
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
            extensions: {},
          }),
      });
      const registry = {
        list: Effect.succeed([
          {
            name: PluginName.make("@lando/slow-bind"),
            version: "1.0.0",
            api: 4 as const,
            contributes: {
              serviceTypes: [serviceType.id],
              get fileSyncEngines() {
                fileSyncEngineIdReads += 1;
                return [
                  {
                    id: "mutagen",
                    supports: { platform: ["linux", "darwin", "win32"] },
                    capabilities: {
                      modes: ["two-way-safe"],
                      remoteAgentDeployment: "none",
                      exclusionPatterns: true,
                      conflictReporting: false,
                      progressReporting: false,
                    },
                  },
                ];
              },
            },
          } as unknown as PluginManifest,
        ]),
        load: () => Effect.die("not needed"),
        loadServiceType: () => Effect.succeed(serviceType),
        loadServiceFeature: (id: string) =>
          id === serviceType.testFeature.id
            ? Effect.succeed({ definition: serviceType.testFeature, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadAppFeature: () => Effect.die("not used"),
      };
      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "slow-sync-app",
              runtime: 4,
              services: {
                [ServiceName.make("web")]: { type: "accelerated-appmount", home: false },
                [ServiceName.make("api")]: { type: "accelerated-appmount", home: false },
              },
            },
            slowBindMountCapabilities,
          ),
        ).pipe(
          Effect.provide(
            AppPlannerLayer.layer.pipe(
              Layer.provide(Layer.mergeAll(Layer.succeed(PluginRegistry, registry), pathsServiceLayer())),
            ),
          ),
        ),
      );

      expect(fileSyncEngineIdReads).toBe(1);
      expect(appPlan.fileSync).toHaveLength(2);
    });
  });

  test("fails unknown service types with LandofileValidationError", async () => {
    await withTempCwd(async () => {
      const exit = await planExit({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("cache")]: {
            type: "totally-not-a-service",
            image: "redis:7",
          },
        },
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      expect(failure._tag).toBe("LandofileValidationError");
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
          "services.cache.type",
        ]);
      }
    });
  });

  test("wraps service type validation failures as LandofileValidationError", async () => {
    await withTempCwd(async () => {
      const exit = await planExit({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("worker")]: { type: "compose" },
        },
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure._tag).toBe("LandofileValidationError");
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
          "services.worker.type",
        ]);
        expect(failure.message).toContain("requires an image or build artifact");
      }
    });
  });

  test("a Compose build fails at planning when the provider lacks artifactBuild", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(
        {
          name: "myapp",
          runtime: 4,
          services: {
            [ServiceName.make("worker")]: {
              type: "compose",
              build: { context: "." },
              home: false,
            },
          },
        },
        {
          ...providerLandoCapabilities,
          artifactBuild: false,
        },
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure._tag).toBe("CapabilityError");
        expect(failure.service).toBe("worker");
        expect(failure.feature).toBe("artifact build");
        expect(failure.capability).toBe("artifactBuild");
        expect(failure.remediation).toContain("pre-built image reference");
      }
    });
  });

  test("fails before apply when a planned service requires an unsupported provider capability", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(landofileFixture, {
        ...providerLandoCapabilities,
        bindMounts: false,
        bindMountPerformance: "none",
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      expect(failure).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        feature: "bind mount",
        capability: "bindMounts",
        providerId: "lando",
        remediation: "Choose a provider with bind mount support or remove bind mounts from service web.",
      });
    });
  });

  test("fails before apply when published ports require an unsupported provider capability", async () => {
    await withTempCwd(async () => {
      const exit = await planExitWithCustomRegistry(
        {
          name: "published-app",
          runtime: 4,
          services: { [ServiceName.make("web")]: { type: "published-endpoint", home: false } },
        },
        { ...providerLandoCapabilities, hostPortPublish: "none" },
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(PublicationUnsupportedError);
      expect(failure).toMatchObject({
        _tag: "PublicationUnsupportedError",
        service: "web",
        capability: "hostPortPublish",
        providerId: "lando",
        remediation:
          "Choose a provider with host port publish support or make service web endpoints internal.",
      });
    });
  });

  test("requires the host-port capability for a long-form Compose published port", async () => {
    await withTempCwd(async () => {
      const landofile: LandofileShape = {
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "compose",
            image: "nginx:alpine",
            home: false,
            ports: [{ target: 80, published: 8080, hostIp: "127.0.0.1", protocol: "tcp" }],
          },
        },
      };

      const exit = await planExit(landofile, {
        ...providerLandoCapabilities,
        hostPortPublish: "none",
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(PublicationUnsupportedError);
      expect(failure).toMatchObject({
        _tag: "PublicationUnsupportedError",
        service: "web",
        capability: "hostPortPublish",
      });

      // Proves the failure above came from a genuinely published endpoint, not a vacuous pass.
      const appPlan = await plan(landofile, {
        ...providerLandoCapabilities,
        hostPortPublish: "native",
      });
      expect(appPlan.services[ServiceName.make("web")]?.endpoints).toEqual([
        {
          kind: "published",
          port: 80,
          protocol: "tcp",
          publication: { bindAddress: "127.0.0.1", hostPort: 8080 },
        },
      ]);
    });
  });

  test("does not require host port publishing for unix-socket endpoints", async () => {
    await withTempCwd(async () => {
      const appPlan = await planWithCustomRegistry(
        {
          name: "socketapp",
          runtime: 4,
          services: {
            [ServiceName.make("socket")]: { type: "socket-only", home: false },
          },
        },
        { ...providerLandoCapabilities, hostPortPublish: "none" },
      );

      const socket = appPlan.services[ServiceName.make("socket")];
      expect(socket?.endpoints).toEqual([
        {
          kind: "internal",
          protocol: "unix",
          socketPath: PortablePath.make("/var/run/socket-only.sock"),
          name: "socket",
        },
      ]);
    });
  });

  test("fails before apply when appMount requires an unsupported provider capability", async () => {
    await withTempCwd(async () => {
      const exit = await planExitWithCustomRegistry(
        {
          name: "appmountapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: { type: "appmount-only", home: false },
          },
        },
        {
          ...providerLandoCapabilities,
          bindMounts: false,
          bindMountPerformance: "none",
        },
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure._tag).toBe("CapabilityError");
        expect(failure.service).toBe("web");
        expect(failure.feature).toBe("bind mount");
        expect(failure.capability).toBe("bindMounts");
        expect(failure.providerId).toBe("lando");
        expect(failure.remediation).toBe(
          "Choose a provider with bind mount support or remove bind mounts from service web.",
        );
      }
    });
  });

  test("aggregates per-service storage mounts into AppPlan.stores with default service scope", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "stockapp",
        runtime: 4,
        services: {
          [ServiceName.make("db")]: { type: "postgres", home: false },
          [ServiceName.make("cache")]: { type: "redis", home: false },
        },
      });

      expect(appPlan.stores).toHaveLength(2);
      expect(appPlan.stores.every((s) => s.scope === "service")).toBe(true);
      const postgresMount = appPlan.services[ServiceName.make("db")]?.mounts
        .filter((mount) => mount.type === "volume")
        .find((mount) => mount.target === "/var/lib/postgresql/data")?.store;
      const redisMount = appPlan.services[ServiceName.make("cache")]?.mounts
        .filter((mount) => mount.type === "volume")
        .find((mount) => mount.target === "/data")?.store;
      expect(postgresMount).toBeDefined();
      expect(redisMount).toBeDefined();
      const storeNames = appPlan.stores.map((s) => s.name).sort();
      expect(storeNames).toEqual([postgresMount ?? "", redisMount ?? ""].sort());
    });
  });

  test("aggregates compose-declared named volumes into AppPlan.stores so destroy can preserve them", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "composeapp",
        runtime: 4,
        services: {
          [ServiceName.make("worker")]: {
            type: "compose",
            image: "alpine:3",
            home: false,
            volumes: [
              { type: "volume", source: "worker-state", target: "/var/state", readOnly: false },
              { type: "volume", source: "worker-cache", target: "/var/cache", readOnly: false },
            ],
          },
        },
      });

      const storeNames = appPlan.stores.map((s) => s.name);
      expect(storeNames).toContain("lando-composeapp_worker-cache");
      expect(storeNames).toContain("lando-composeapp_worker-state");
      expect(appPlan.stores.filter((s) => s.name.startsWith("lando-composeapp_"))).toEqual([
        { name: "lando-composeapp_worker-cache", scope: "app", kind: "data" },
        { name: "lando-composeapp_worker-state", scope: "app", kind: "data" },
      ]);
    });
  });

  test("plans cache storage as cross-app lando-cache volumes with destination-derived keys", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "cacheapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "compose",
            image: "node:22",
            home: false,
            storage: [
              {
                store: "npm-cache",
                target: "/home/node/.npm",
                kind: "cache",
              },
              {
                store: "composer-cache",
                target: "/tmp/composer/cache",
                kind: "cache",
                key: "php-deps",
              },
            ],
          },
        },
      });

      expect(
        appPlan.services[ServiceName.make("web")]?.mounts
          .filter((mount) => mount.type === "volume")
          .map((mount) => mount.store),
      ).toEqual(expect.arrayContaining(["lando-cache-home-node-npm", "lando-cache-php-deps"]));
      expect(appPlan.stores.filter((store) => store.kind === "cache")).toEqual([
        { name: "lando-cache-home-node-npm", scope: "global", kind: "cache", key: "home-node-npm" },
        { name: "lando-cache-php-deps", scope: "global", kind: "cache", key: "php-deps" },
      ]);
    });
  });

  test("lets authored storage win over an overlapping compose volume at the same container path", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "overlapapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "compose",
            image: "node:22",
            volumes: [{ type: "volume", source: "worker-cache", target: "/var/cache", readOnly: false }],
            home: false,
            storage: [
              {
                store: "worker-cache",
                target: "/var/cache",
                kind: "cache",
              },
              {
                store: "extra-data",
                target: "/data/extra",
              },
            ],
          },
        },
      });

      const webStorage =
        appPlan.services[ServiceName.make("web")]?.mounts.filter((mount) => mount.type === "volume") ?? [];
      expect(webStorage.filter((mount) => String(mount.target) === "/var/cache")).toEqual([
        {
          type: "volume",
          store: "lando-cache-var-cache",
          target: PortablePath.make("/var/cache"),
          origin: "authored",
          readOnly: false,
        },
      ]);
      expect(webStorage.map((mount) => mount.store)).toEqual(
        expect.arrayContaining(["lando-cache-var-cache", "extra-data"]),
      );
      expect(appPlan.stores.map((store) => store.name)).toEqual(
        expect.arrayContaining(["lando-cache-var-cache", "extra-data"]),
      );
      expect(appPlan.stores.some((store) => store.name === "lando-overlapapp_worker-cache")).toBe(false);
    });
  });

  test("rejects service-scoped cache storage because cache volumes are global by nature", async () => {
    await withTempCwd(async () => {
      const exit = await planExit({
        name: "badcache",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "compose",
            image: "node:22",
            storage: [
              {
                store: "npm-cache",
                target: "/home/node/.npm",
                scope: "service",
                kind: "cache",
              },
            ],
          },
        },
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues[0]?.message).toContain("kind: cache");
        expect(failure.issues[0]?.message).toContain("scope: service");
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toContain(
          "services.web.storage[0].scope",
        );
      }
    });
  });

  test("fails before apply when service storage requires an unsupported provider capability", async () => {
    await withTempCwd(async () => {
      const exit = await planExit(
        {
          name: "myapp",
          runtime: 4,
          services: {
            [ServiceName.make("db")]: {
              image: "postgres:16",
              home: false,
              environment: { POSTGRES_PASSWORD: "lando" },
            },
          },
        },
        { ...providerLandoCapabilities, persistentStorage: false },
      );

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      if (failure instanceof CapabilityError) {
        expect(failure._tag).toBe("CapabilityError");
        expect(failure.service).toBe("db");
        expect(failure.feature).toBe("persistent storage");
        expect(failure.capability).toBe("persistentStorage");
        expect(failure.providerId).toBe("lando");
        expect(failure.remediation).toBe(
          "Choose a provider with persistent storage support or remove persistent storage from service db.",
        );
      }
    });
  });

  test("rejects storage scope: global with NotImplementedError until cross-app global storage is supported", async () => {
    await withTempCwd(async () => {
      const exit = await planExit({
        name: "globalapp",
        runtime: 4,
        services: {
          [ServiceName.make("worker")]: {
            type: "compose",
            image: "alpine:3",
            home: false,
            storage: [
              {
                store: "cross-app-cache",
                target: "/cache",
                scope: "global",
              },
            ],
          },
        },
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(NotImplementedError);
      if (failure instanceof NotImplementedError) {
        expect(failure._tag).toBe("NotImplementedError");
        expect(failure.message).toContain("worker");
        expect(failure.message).toContain("services.worker.storage[0]");
        // The offered host bind must be the one the storage guide's executable example and
        // scenario fixture use, so the remediation cannot drift away from a valid snippet.
        const offered = /mounts: \["([^"]+)"\]/u.exec(failure.remediation)?.[1];
        expect(typeof offered).toBe("string");
        const guide = await Bun.file(
          new URL("../../../docs/guides/storage/fixtures/share-storage/.lando.yml", import.meta.url),
        ).text();
        expect(guide).toContain(`- "${offered}"`);
      }
    });
  });

  test("an app mount without a type preset or authored excludes has none", async () => {
    await withTempCwd(async () => {
      const appPlan = await planWithCustomRegistry({
        name: "defapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: { type: "appmount-only", home: false },
        },
      });
      const web = appPlan.services[ServiceName.make("web")];
      expect(serviceAppMount(web ?? { mounts: [] })?.excludes).toEqual([]);
      expect(
        web?.mounts.some((mount) => mount.type === "volume" && String(mount.target).startsWith("/app/")),
      ).toBe(false);
    });
  });

  test("user-authored excludes are the only app-mount excludes without a type preset", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "extapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "compose",
            image: "alpine",
            home: false,
            appMount: { target: "/app", excludes: ["dist"] },
          },
        },
      });
      const web = appPlan.services[ServiceName.make("web")];
      expect(serviceAppMount(web ?? { mounts: [] })?.excludes).toEqual(["dist"]);
    });
  });

  test("service-type framework presets are preserved when user provides additional excludes", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        {
          name: "pyapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: {
              image: "python:3.12",
              home: false,
              appMount: { target: "/app", excludes: ["dist"] },
            },
          },
        },
        providerLandoCapabilities,
      );
      const web = appPlan.services[ServiceName.make("web")];
      expect(serviceAppMount(web ?? { mounts: [] })?.excludes).toEqual(["__pycache__", ".venv", "dist"]);
    });
  });

  test.each([
    {
      label: "ordinary",
      capabilities: providerLandoCapabilities,
      reason: "native-provider",
      web: "ordinary",
    },
    {
      label: "accelerated",
      capabilities: slowBindMountCapabilities,
      reason: "sole-engine",
      web: "accelerated",
    },
  ] as const)(
    "lando info explains the file sync of a dependency environment job on an $label app",
    async (row) => {
      await withTempCwd(async () => {
        // Given a Python service whose dependency environment Lando fills in a generated job.
        const appPlan = await plan(
          {
            name: "pyapp",
            runtime: 4,
            services: { [ServiceName.make("web")]: { type: "python:3.12", home: false } },
          },
          row.capabilities,
        );

        // When
        const info = projectFileSyncPolicy(appPlan);

        // Then every service has a recorded reason; the job always binds the project directly.
        expect(info.reason).toBe(row.reason);
        expect(info.services.map(({ service, mode, reason }) => [service, mode, reason])).toEqual([
          ["web", row.web, row.reason],
          ["python-env", "ordinary", row.web === "accelerated" ? "generated-job" : row.reason],
        ]);
      });
    },
  );

  test("compatible Python services use one app-scoped dependency environment and one prepare job", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        {
          name: "pyapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: {
              type: "python:3.12",
              home: false,
            },
            [ServiceName.make("worker")]: {
              type: "python:3.12",
              home: false,
            },
          },
        },
        providerLandoCapabilities,
      );
      const web = appPlan.services[ServiceName.make("web")];
      expect(serviceAppMount(web ?? { mounts: [] })?.excludes).toEqual(["__pycache__", ".venv"]);
      const venvStores = ["web", "worker"].map((name) => {
        const mount = appPlan.services[ServiceName.make(name)]?.mounts.find(
          (entry) => entry.type === "volume" && entry.target === "/app/.venv",
        );
        expect(mount).toMatchObject({ type: "volume", origin: "service", readOnly: false });
        if (mount?.type !== "volume") throw new Error("Expected a venv overlay");
        expect(appPlan.stores.find((store) => store.name === mount.store)).toMatchObject({
          scope: "app",
          kind: "data",
        });
        return mount.store;
      });
      expect(new Set(venvStores).size).toBe(1);
      const job = appPlan.services[ServiceName.make("python-env")];
      expect(job).toMatchObject({
        dependsOn: [],
        endpoints: [],
        routes: [],
        user: "root",
        mounts: [
          { role: "app", realization: "passthrough" },
          { target: "/app/.venv", store: venvStores[0] },
          { target: "/var/lib/lando/uv-cache", store: "lando-cache-uv" },
        ],
      });
      for (const name of ["web", "worker"]) {
        expect(appPlan.services[ServiceName.make(name)]?.dependsOn).toContainEqual({
          service: ServiceName.make("python-env"),
          condition: "service_completed_successfully",
          required: true,
        });
      }
    });
  });

  test("python appMount.includes opts the host venv back in without affecting other services", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "pyapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "python:3.12",
            home: false,
            appMount: { target: "/app", includes: [".venv"] },
          },
          [ServiceName.make("worker")]: { type: "python:3.12", home: false },
        },
      });
      const web = appPlan.services[ServiceName.make("web")];
      const worker = appPlan.services[ServiceName.make("worker")];
      expect(serviceAppMount(web ?? { mounts: [] })?.includes).toContain(".venv");
      expect(web?.mounts.some((mount) => mount.target === "/app/.venv")).toBe(false);
      expect(worker?.mounts).toContainEqual(
        expect.objectContaining({ type: "volume", target: "/app/.venv" }),
      );
    });
  });

  test("refuses a consumer mount nested under its managed Python environment", async () => {
    await withTempCwd(async () => {
      await expect(
        plan({
          name: "pyapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: {
              type: "python:3.12",
              storage: [{ store: "nested", target: "/app/.venv/lib" }],
            },
          },
        }),
      ).rejects.toMatchObject({
        _tag: "LandofileValidationError",
        issues: [
          expect.objectContaining({
            path: ["services", "web", "storage"],
            message: expect.stringContaining("/app/.venv/lib"),
          }),
        ],
      });
    });
  });

  test("FileSyncPlan session.excludes carries only fixed sync ignores without type presets", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(
        {
          name: "myapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: { type: "compose", image: "alpine", home: false },
          },
        },
        slowBindMountCapabilities,
      );
      const webEntry = appPlan.fileSync.find((e) => String(e.session.service) === "web");
      expect(webEntry).toBeDefined();
      expect(webEntry?.session.excludes).toEqual([".git"]);
    });
  });

  test("expands appMount.excludes into volume-shadow stores in AppPlan.stores", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "shadowapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            type: "compose",
            image: "alpine",
            home: false,
            appMount: {
              target: "/app",
              excludes: ["node_modules", "vendor"],
            },
          },
        },
      });

      const storeNames = appPlan.stores.map((s) => s.name).sort();
      expect(storeNames).toEqual([
        "lando-shadowapp--web--shadow--app-node-modules-ad806e3f",
        "lando-shadowapp--web--shadow--app-vendor-64784057",
      ]);
      expect(appPlan.stores.every((s) => s.scope === "service")).toBe(true);

      const web = appPlan.services[ServiceName.make("web")];
      const shadowTargets =
        web?.mounts
          .filter((mount) => mount.type === "volume")
          .map((entry) => entry.target)
          .sort() ?? [];
      expect(shadowTargets).toEqual([
        PortablePath.make("/app/node_modules"),
        PortablePath.make("/app/vendor"),
      ]);
      expect(serviceAppMount(web ?? { mounts: [] })?.excludes).toEqual(["node_modules", "vendor"]);
    });
  });

  test("shadow store names for /app/node_modules and /app/node-modules are distinct (no collision)", async () => {
    await withTempCwd(async () => {
      const makeApp = (exclude: string) =>
        plan({
          name: "shadowapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: {
              type: "compose",
              image: "alpine",
              home: false,
              appMount: { target: "/app", excludes: [exclude] },
            },
          },
        });

      const planUnderscored = await makeApp("node_modules");
      const planHyphenated = await makeApp("node-modules");

      const namesUnderscored = planUnderscored.stores.map((s) => s.name);
      const namesHyphenated = planHyphenated.stores.map((s) => s.name);
      expect(namesUnderscored).toContain("lando-shadowapp--web--shadow--app-node-modules-ad806e3f");
      expect(namesHyphenated).toContain("lando-shadowapp--web--shadow--app-node-modules-6a42fc95");
      expect(namesUnderscored).not.toContain("lando-shadowapp--web--shadow--app-node-modules-6a42fc95");
    });
  });

  test("image: postgres and postgres:16 classify as the postgres service type", async () => {
    await withTempCwd(async () => {
      const bareApp = await plan({
        name: "myapp",
        runtime: 4,
        services: { [ServiceName.make("db")]: { image: "postgres", home: false } },
      });
      expect(bareApp.services[ServiceName.make("db")]?.type).toBe("postgres");

      const taggedApp = await plan({
        name: "myapp",
        runtime: 4,
        services: { [ServiceName.make("db")]: { image: "postgres:16", home: false } },
      });
      expect(taggedApp.services[ServiceName.make("db")]?.type).toBe("postgres");
    });
  });

  test("images with a postgres prefix but a different name plan as raw services", async () => {
    await withTempCwd(async () => {
      for (const image of ["postgrest:latest", "postgresml:latest"]) {
        const app = await plan({
          name: "myapp",
          runtime: 4,
          services: { [ServiceName.make("db")]: { image } },
        });

        expect(app.services[ServiceName.make("db")]?.type).toBe("lando");
      }
    });
  });

  test("emits a per-app bridge network for multi-service apps", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan(landofileFixture);

      expect(appPlan.networking?.perAppBridge).toEqual({ name: "lando-myapp", driver: "bridge" });
    });
  });

  test("emits a per-app bridge network for single-service apps and slugifies the network name", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "my app",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: { type: "node:22" },
        },
      });

      expect(appPlan.networking?.perAppBridge).toEqual({ name: "lando-my-app", driver: "bridge" });
    });
  });

  for (const { label, name, slug } of [
    { label: "spaces", name: "My App", slug: "my-app" },
    { label: "commas", name: "c,o,m,m,a", slug: "c-o-m-m-a" },
    { label: "uppercase letters", name: "UPPER", slug: "upper" },
    { label: "punctuation", name: "bad name!", slug: "bad-name" },
    { label: "an over-length value", name: "a".repeat(100), slug: "a".repeat(57) },
    { label: "digits and hyphens", name: "lando-4-app", slug: "lando-4-app" },
    { label: "the DNS-safe boundary", name: "b".repeat(57), slug: "b".repeat(57) },
  ]) {
    test(`normalizes ${label} into DNS-safe runtime app identity`, async () => {
      // Given
      const landofile: LandofileShape = {
        name,
        runtime: 4,
        services: { [ServiceName.make("web")]: { type: "node:22" } },
      };

      // When
      const appPlan = await withTempCwd(() => plan(landofile));

      // Then
      expect(appPlan.name).toBe(name);
      expect(appPlan.id).toBe(AppId.make(slug));
      expect(appPlan.slug).toBe(slug);
      expect(appPlan.networking?.perAppBridge).toEqual({ name: `lando-${slug}`, driver: "bridge" });
      expect(appPlan.networking?.sharedNetworkMembership?.aliases[ServiceName.make("web")]).toContain(
        `web.${slug}.internal`,
      );
      expect(appPlan.routes[0]?.hostname).toBe(`web.${slug}.lndo.site`);
    });
  }

  test("omits networks when the app declares no services", async () => {
    await withTempCwd(async () => {
      const appPlan = await plan({
        name: "emptyapp",
        runtime: 4,
        services: {},
      });

      expect(appPlan.networking).toBeUndefined();
    });
  });

  test("keeps probe kinds and accepts healthy dependencies on HTTP readiness and TCP native health", async () => {
    await withTempCwd(async () => {
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "myapp",
        services: {
          web: {
            image: "node:lts",
            readiness: { kind: "http", url: "http://localhost:9000/ready", timeoutSeconds: 0.75 },
          },
          db: {
            image: "node:lts",
            healthcheck: { kind: "tcp", port: 8080 },
            depends_on: { web: { condition: "service_healthy" } },
          },
          worker: { image: "node:lts", depends_on: { db: { condition: "service_healthy" } } },
        },
      });
      const result = await planExit(landofile);
      if (Exit.isFailure(result)) throw new Error(Cause.pretty(result.cause));
      expect(result.value.services[ServiceName.make("web")]?.readiness).toMatchObject({
        kind: "http",
        url: "http://localhost:9000/ready",
        timeoutSeconds: 0.75,
      });
      expect(result.value.services[ServiceName.make("db")]?.healthcheck).toMatchObject({
        kind: "tcp",
        port: 8080,
      });
      expect(result.value.services[ServiceName.make("db")]?.dependsOn).toMatchObject([
        { service: "web", condition: "service_healthy" },
      ]);
      expect(result.value.services[ServiceName.make("worker")]?.dependsOn).toMatchObject([
        { service: "db", condition: "service_healthy" },
      ]);
    });
  });

  test.each([undefined, 0, 65536, 3.5])("rejects invalid authored TCP port %p", async (port) => {
    await withTempCwd(async () => {
      const exit = await compiledPlanExit({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("web")]: {
            image: "node:lts",
            home: false,
            healthcheck: {
              kind: "tcp",
              ...(port === undefined ? {} : { port }),
              intervalSeconds: 10,
              timeoutSeconds: 5,
              retries: 5,
            },
          },
        },
      });

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues[0]?.path).toEqual(["services", "web", "healthcheck", "port"]);
      }
    });
  });

  test.each([undefined, "/health", "ftp://localhost/health", "http:///health"])(
    "rejects invalid authored HTTP URL %s",
    async (url) => {
      await withTempCwd(async () => {
        const exit = await compiledPlanExit({
          name: "myapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: {
              image: "node:lts",
              home: false,
              healthcheck: {
                kind: "http",
                ...(url === undefined ? {} : { url }),
                intervalSeconds: 10,
                timeoutSeconds: 5,
                retries: 5,
              },
            },
          },
        });

        const failure = expectSomeFailure(exit);
        expect(failure).toBeInstanceOf(LandofileValidationError);
        if (failure instanceof LandofileValidationError) {
          expect(failure.issues[0]?.path).toEqual(["services", "web", "healthcheck", "url"]);
        }
      });
    },
  );

  test("rejects a partial healthcheck without a default command rather than silently dropping it", async () => {
    await withTempCwd(async () => {
      const exit = await planExit({
        name: "myapp",
        runtime: 4,
        services: {
          [ServiceName.make("db")]: {
            image: "node:lts",
            home: false,
            healthcheck: {
              intervalSeconds: 30,
            },
          },
        },
      });
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure.issues[0]?.path).toEqual(["services", "db", "healthcheck", "command"]);
      }
    });
  });

  test("plans a Compose CMD healthcheck with parsed durations", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-healthcheck",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          healthcheck: {
            test: ["CMD", "curl", "-f", "http://localhost"],
            interval: "30s",
            timeout: "1m30s",
            retries: 3,
            start_period: "1h2m3s",
          },
        },
      },
    });

    // When
    const appPlan = await plan(landofile);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.healthcheck).toEqual({
      kind: "command",
      command: ["curl", "-f", "http://localhost"],
      intervalSeconds: 30,
      timeoutSeconds: 90,
      retries: 3,
      startPeriodSeconds: 3723,
    });
  });

  test("plans a Compose CMD-SHELL healthcheck as a string command", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-shell-healthcheck",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          healthcheck: { test: ["CMD-SHELL", "echo ready"] },
        },
      },
    });

    // When
    const appPlan = await plan(landofile);

    // Then
    const healthcheck = appPlan.services[ServiceName.make("web")]?.healthcheck;
    expect(healthcheck?.command).toBe("echo ready");
    expect(healthcheck?.command).not.toEqual(["sh", "-c", "echo ready"]);
  });

  test("retains a Compose-disabled healthcheck without a command", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-disabled-healthcheck",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          healthcheck: { disable: true },
        },
      },
    });

    // When
    const appPlan = await plan(landofile);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.healthcheck).toEqual({
      kind: "none",
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    });
  });

  test("preserves raw Compose start_interval only in the compose extension", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-start-interval",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          healthcheck: {
            test: ["CMD", "true"],
            start_interval: "5s",
          },
        },
      },
    });

    // When
    const appPlan = await plan(landofile, composePreservedPathCapabilities);

    // Then
    const servicePlan = appPlan.services[ServiceName.make("web")];
    expect(servicePlan?.extensions).toMatchObject({
      compose: { healthcheck: { start_interval: "5s" } },
    });
    expect(servicePlan?.healthcheck).not.toHaveProperty("startInterval");
    expect(servicePlan?.healthcheck).not.toHaveProperty("startIntervalSeconds");
  });

  test.each([2, 0.0015])(
    "retains Lando startIntervalSeconds %p in the plan and emits a native start_interval of the same duration",
    async (startIntervalSeconds) => {
      // Given
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "lando-start-interval-seconds",
        runtime: 4,
        services: {
          web: {
            image: "node:lts",
            home: false,
            healthcheck: {
              command: ["true"],
              startIntervalSeconds,
            },
          },
        },
      });

      // When
      const appPlan = await plan(landofile, composePreservedPathCapabilities);

      // Then the Lando timing and native lowering remain separate, and the native value
      // decodes to the authored duration rather than to unparseable exponent notation.
      const servicePlan = appPlan.services[ServiceName.make("web")];
      const compose = servicePlan?.extensions.compose;
      const nativeStartInterval =
        Predicate.isObject(compose) && Predicate.isObject(compose.healthcheck)
          ? compose.healthcheck.start_interval
          : undefined;
      expect(Schema.decodeUnknownSync(ComposeDurationSecondsField)(nativeStartInterval)).toBe(
        startIntervalSeconds,
      );
      expect(servicePlan?.healthcheck).not.toHaveProperty("startInterval");
      expect(servicePlan?.healthcheck?.startIntervalSeconds).toBe(startIntervalSeconds);
      expect(servicePlan?.healthcheck).not.toHaveProperty("start_interval");
    },
  );

  test("does not emit readiness startIntervalSeconds as native start_interval", async () => {
    // Given readiness is Lando-run, not a container healthcheck.
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "readiness-start-interval-seconds",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          readiness: {
            command: ["true"],
            startIntervalSeconds: 2,
          },
        },
      },
    });

    // When
    const appPlan = await plan(landofile, composePreservedPathCapabilities);

    // Then readiness never feeds the native healthcheck extension.
    const servicePlan = appPlan.services[ServiceName.make("web")];
    expect(servicePlan?.extensions.compose).toBeUndefined();
    expect(servicePlan?.readiness).toMatchObject({
      kind: "command",
      command: ["true"],
      startIntervalSeconds: 2,
    });
  });

  test("preserves Compose labels and healthcheck start_interval together", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-healthcheck-and-labels",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          labels: { "io.lando.role": "web" },
          healthcheck: {
            test: ["CMD", "true"],
            start_interval: "5s",
          },
        },
      },
    });

    // When
    const appPlan = await plan(landofile, composePreservedPathCapabilities);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.extensions).toMatchObject({
      compose: {
        labels: { "io.lando.role": "web" },
        healthcheck: { start_interval: "5s" },
      },
    });
  });

  test("uses Lando healthcheck defaults for a Compose healthcheck", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "compose-healthcheck-defaults",
      runtime: 4,
      services: {
        web: {
          image: "node:lts",
          home: false,
          healthcheck: { test: ["CMD", "true"] },
        },
      },
    });

    // When
    const appPlan = await plan(landofile);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.healthcheck).toEqual({
      kind: "command",
      command: ["true"],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    });
  });

  test("applies the resolved base default feature stack alongside resolution and app features", async () => {
    await withTempCwd(async () => {
      // The whole lando base default stack is resolved through the registry;
      // the first default id carries the observable env so the test proves the
      // base defaults are applied, not silently dropped, while the rest are
      // served as no-ops. The service type's own resolution never lists them.
      const observedBaseDefaultId = LANDO_BASE_DEFAULT_FEATURE_IDS[0] ?? "lando.user-id";
      const baseDefaultFeatures = new Map<string, ServiceFeatureDefinition>(
        LANDO_BASE_DEFAULT_FEATURE_IDS.map((id, index) => [
          id,
          {
            id,
            priority: 100 + index,
            apply: (ctx) =>
              Effect.sync(() => {
                if (id === observedBaseDefaultId) ctx.addEnv("BASE_DEFAULT_APPLIED", "1");
              }),
          },
        ]),
      );
      const resolutionFeature: ServiceFeatureDefinition = {
        id: "test.resolution-feature",
        priority: 700,
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.setArtifact({ kind: "ref", ref: "alpine:3.22" });
            ctx.addEnv("RESOLUTION_FEATURE_APPLIED", "1");
          }),
      };
      const serviceType: ServiceType = {
        id: "base-default-backed",
        name: "base-default-backed",
        base: "lando",
        schema: Schema.Unknown,
        resolve: (input) =>
          Effect.succeed({
            base: "lando" as const,
            normalizedConfig: input.service,
            features: [{ id: resolutionFeature.id }],
          }),
      };
      const appFeature: AppFeatureDefinition = {
        id: "test.base-default-aware",
        priority: 100,
        activatedBy: { services: { type: serviceType.id } },
        selectors: { types: [serviceType.id] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addEnv("APP_FEATURE_APPLIED", "1"));
          }),
      };
      const features = new Map<string, ServiceFeatureDefinition>([
        ...baseDefaultFeatures,
        [resolutionFeature.id, resolutionFeature],
      ]);
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/base-default"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { serviceTypes: [serviceType.id], appFeatures: [appFeature.id] },
          }),
        ]),
        loadServiceType: (id: string) =>
          id === serviceType.id
            ? Effect.succeed(serviceType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) => {
          const definition = features.get(id);
          return definition === undefined
            ? Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              )
            : Effect.succeed({ definition, pluginId: "test" });
        },
        loadAppFeature: (id: string) =>
          id === appFeature.id
            ? Effect.succeed({ definition: appFeature, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: serviceType.id, home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      const environment = appPlan.services[ServiceName.make("web")]?.environment;
      expect(environment?.BASE_DEFAULT_APPLIED).toBe("1");
      expect(environment?.RESOLUTION_FEATURE_APPLIED).toBe("1");
      expect(environment?.APP_FEATURE_APPLIED).toBe("1");
    });
  });

  test("seeds composed services with the authored election, host facts, and deduped base defaults", async () => {
    await withTempCwd(async () => {
      const duplicatedDefaultId = LANDO_BASE_DEFAULT_FEATURE_IDS[0] ?? "lando.user-id";
      let duplicatedFeatureApplications = 0;
      const baseDefaultFeatures = new Map<string, ServiceFeatureDefinition>(
        LANDO_BASE_DEFAULT_FEATURE_IDS.map((id, index) => [
          id,
          {
            id,
            priority: 100 + index,
            apply: (ctx) =>
              Effect.sync(() => {
                if (id === duplicatedDefaultId) {
                  duplicatedFeatureApplications += 1;
                  ctx.addEnv("LANDO_HOST_OS", ctx.host?.os ?? "missing");
                  ctx.addEnv("IS_APP_PRIMARY", ctx.primary ? "yes" : "no");
                }
              }),
          },
        ]),
      );
      const serviceType: ServiceType = {
        id: "compose-seed-backed",
        name: "compose-seed-backed",
        base: "lando",
        schema: Schema.Unknown,
        resolve: (input) =>
          Effect.succeed({
            base: "lando" as const,
            normalizedConfig: input.service,
            features: [{ id: duplicatedDefaultId }],
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/compose-seed"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { serviceTypes: [serviceType.id] },
          }),
        ]),
        loadServiceType: (id: string) =>
          id === serviceType.id
            ? Effect.succeed(serviceType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) => {
          const definition = baseDefaultFeatures.get(id);
          return definition === undefined
            ? Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              )
            : Effect.succeed({ definition, pluginId: "test" });
        },
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              primary: ServiceName.make("api"),
              services: {
                [ServiceName.make("api")]: {
                  type: serviceType.id,
                  image: "alpine:3.22",
                  home: false,
                },
              },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      const servicePlan = appPlan.services[ServiceName.make("api")];
      expect(appPlan.primaryService).toBe(ServiceName.make("api"));
      expect(servicePlan?.environment.IS_APP_PRIMARY).toBe("yes");
      expect(servicePlan?.environment.LANDO_HOST_OS).toBe(process.platform);
      expect(duplicatedFeatureApplications).toBe(1);
    });
  });

  test("exposes base default feature ids to app-feature hasFeature activation", async () => {
    await withTempCwd(async () => {
      const baseOnlyFeatureId = LANDO_BASE_DEFAULT_FEATURE_IDS[1] ?? "lando.storage";
      const baseDefaultFeatures = new Map<string, ServiceFeatureDefinition>(
        LANDO_BASE_DEFAULT_FEATURE_IDS.map((id, index) => [
          id,
          {
            id,
            priority: 100 + index,
            apply: (ctx) =>
              Effect.sync(() => {
                if (id === baseOnlyFeatureId) ctx.addEnv("BASE_ONLY_FEATURE_COMPOSED", "1");
              }),
          },
        ]),
      );
      const compositionGateFeature: ServiceFeatureDefinition = {
        id: "test.composition-gate",
        priority: 900,
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.setArtifact({ kind: "ref", ref: "alpine:3.22" });
            ctx.addEnv("COMPOSITION_GATE", "1");
          }),
      };
      const serviceType: ServiceType = {
        id: "base-default-ids-only",
        name: "base-default-ids-only",
        base: "lando",
        schema: Schema.Unknown,
        resolve: (input) =>
          Effect.succeed({
            base: "lando" as const,
            normalizedConfig: input.service,
            features: [{ id: compositionGateFeature.id }],
          }),
      };
      const appFeature: AppFeatureDefinition = {
        id: "test.base-default-has-feature",
        priority: 100,
        activatedBy: { services: { hasFeature: baseOnlyFeatureId } },
        selectors: { hasFeature: [baseOnlyFeatureId] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addEnv("ACTIVATED_BY_BASE_DEFAULT", "1"));
          }),
      };
      const features = new Map<string, ServiceFeatureDefinition>([
        ...baseDefaultFeatures,
        [compositionGateFeature.id, compositionGateFeature],
      ]);
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/base-default-ids"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { serviceTypes: [serviceType.id], appFeatures: [appFeature.id] },
          }),
        ]),
        loadServiceType: (id: string) =>
          id === serviceType.id
            ? Effect.succeed(serviceType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) => {
          const definition = features.get(id);
          return definition === undefined
            ? Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              )
            : Effect.succeed({ definition, pluginId: "test" });
        },
        loadAppFeature: (id: string) =>
          id === appFeature.id
            ? Effect.succeed({ definition: appFeature, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `App feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      const appPlan = await Effect.runPromise(
        Effect.flatMap(AppPlanner, (appPlanner) =>
          planTestLandofile(
            appPlanner,
            {
              name: "myapp",
              runtime: 4,
              services: { [ServiceName.make("web")]: { type: serviceType.id, home: false } },
            },
            providerLandoCapabilities,
          ),
        ).pipe(
          Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
          Effect.provide(Layer.succeed(PluginRegistry, registry)),
        ),
      );

      const environment = appPlan.services[ServiceName.make("web")]?.environment;
      expect(environment?.BASE_ONLY_FEATURE_COMPOSED).toBe("1");
      expect(environment?.ACTIVATED_BY_BASE_DEFAULT).toBe("1");
    });
  });

  test("rolls the app-plan cache key when the resolved feature set changes for the same Landofile", async () => {
    await withTempCwd(async () => {
      const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-plan-feature-cache-")));
      process.env.LANDO_USER_CACHE_ROOT = cacheRoot;

      // The resolver flips the feature set between runs while the Landofile
      // bytes stay identical: run 1 emits ONE_FEATURE, run 2 emits TWO_FEATURE.
      // A feature-blind cache key would serve run 1's stale plan on run 2.
      let resolveCalls = 0;
      const oneFeature: ServiceFeatureDefinition = {
        id: "test.one-feature",
        priority: 500,
        apply: (ctx) => Effect.sync(() => ctx.addEnv("ONE_FEATURE", "1")),
      };
      const twoFeature: ServiceFeatureDefinition = {
        id: "test.two-feature",
        priority: 500,
        apply: (ctx) => Effect.sync(() => ctx.addEnv("TWO_FEATURE", "1")),
      };
      const features = new Map<string, ServiceFeatureDefinition>([
        [oneFeature.id, oneFeature],
        [twoFeature.id, twoFeature],
      ]);
      const serviceType: ServiceType = {
        id: "feature-flip",
        name: "feature-flip",
        base: "l337",
        schema: Schema.Unknown,
        resolve: (input) =>
          Effect.sync(() => {
            resolveCalls += 1;
            return {
              base: "l337" as const,
              normalizedConfig: input.service,
              features: [{ id: resolveCalls === 1 ? oneFeature.id : twoFeature.id }],
            };
          }),
      };
      const registry = {
        ...customPluginRegistry,
        list: Effect.succeed([
          Schema.decodeUnknownSync(PluginManifest)({
            name: PluginName.make("@example/feature-flip"),
            version: "1.0.0",
            api: 4 as const,
            contributes: { serviceTypes: [serviceType.id] },
          }),
        ]),
        loadServiceType: (id: string) =>
          id === serviceType.id
            ? Effect.succeed(serviceType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) => {
          const definition = features.get(id);
          return definition === undefined
            ? Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              )
            : Effect.succeed({ definition, pluginId: "test" });
        },
      };
      const layer = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(AppCacheService.layer, Layer.succeed(PluginRegistry, registry), pathsServiceLayer()),
        ),
      );
      const landofile: LandofileShape = {
        name: "feature-flip-app",
        runtime: 4,
        services: { [ServiceName.make("web")]: { type: serviceType.id, image: "alpine:3.22", home: false } },
      };

      try {
        const runPlan = () =>
          Effect.runPromise(
            Effect.flatMap(AppPlanner, (planner) =>
              planTestLandofile(planner, landofile, providerLandoCapabilities),
            ).pipe(Effect.provide(layer)),
          );

        const first = await runPlan();
        const second = await runPlan();

        expect(first.services[ServiceName.make("web")]?.environment.ONE_FEATURE).toBe("1");
        expect(first.services[ServiceName.make("web")]?.environment.TWO_FEATURE).toBeUndefined();
        expect(second.services[ServiceName.make("web")]?.environment.TWO_FEATURE).toBe("1");
        expect(second.services[ServiceName.make("web")]?.environment.ONE_FEATURE).toBeUndefined();
        expect(resolveCalls).toBe(2);
      } finally {
        if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
        else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  describe("service-type version pinning", () => {
    const makeMatrixServiceType = (id: string): ServiceType =>
      makeLegacyServiceTypeFake({
        id,
        toServicePlan: ({ name, provider = ProviderId.make("lando"), metadata }) =>
          makeServicePlanFixture({
            name: ServiceName.make(name),
            type: id,
            provider,
            artifact: { kind: "ref", ref: `${id}:latest` },
            environment: {},
            mounts: [],
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
            extensions: {},
          }),
      });

    test("rejects an unavailable catalog version instead of guessing an image tag", async () => {
      await withTempCwd(async () => {
        const exit = await planExit({
          name: "myapp",
          runtime: 4,
          services: { [ServiceName.make("db")]: { type: "mariadb:10.6", home: false } },
        });
        const failure = expectSomeFailure(exit);
        expect(failure).toBeInstanceOf(LandofileValidationError);
        if (failure instanceof LandofileValidationError) {
          expect(failure._tag).toBe("LandofileValidationError");
          expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
            "services.db.type",
          ]);
          expect(failure.issues[0]?.message).toContain("Supported versions: 10.11, 11.4, 11.8");
        }
      });
    });

    test("resolves a catalog version through its published artifact instead of an id convention", async () => {
      await withTempCwd(async () => {
        const appPlan = await plan({
          name: "myapp",
          runtime: 4,
          services: { [ServiceName.make("db")]: { type: "mongodb:7", home: false } },
        });

        expect(appPlan.services[ServiceName.make("db")]?.artifact).toEqual({ kind: "ref", ref: "mongo:7" });
      });
    });

    test("rejects a requested version when the ServiceType declares no shipped matrix", async () => {
      const serviceType = makeMatrixServiceType("matrixless");

      const exit = await Effect.runPromiseExit(resolvePinnedArtifactTag("/app", "db", serviceType, "1.0"));

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure._tag).toBe("LandofileValidationError");
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
          "services.db.type",
        ]);
        expect(failure.message).toContain("does not publish any supported versions");
      }
    });

    test("rejects a declared version whose ServiceType omits its artifact pin", async () => {
      const serviceType = {
        ...makeMatrixServiceType("incomplete-matrix"),
        versions: ["1.0"],
        artifacts: {},
      };

      const exit = await Effect.runPromiseExit(resolvePinnedArtifactTag("/app", "db", serviceType, "1.0"));

      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (failure instanceof LandofileValidationError) {
        expect(failure._tag).toBe("LandofileValidationError");
        expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
          "services.db.type",
        ]);
        expect(failure.message).toContain("does not publish an artifact for supported version 1.0");
      }
    });

    test("resolves a colon-bearing service type id as a whole exact match, not name:version", async () => {
      await withTempCwd(async () => {
        const appPlan = await plan({
          name: "myapp",
          runtime: 4,
          services: {
            [ServiceName.make("web")]: { type: "php:8.2" },
          },
        });
        const webPlan = appPlan.services[ServiceName.make("web")];
        expect(webPlan?.type).toBe("php:8.2");
        expect(webPlan?.artifact).toEqual({ kind: "ref", ref: "php:8.2-apache-bookworm" });
      });
    });

    test("rolls the app-plan cache when a version pin changes", async () => {
      await withTempCwd(async () => {
        const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
        const cacheRoot = await mkdtemp(join(tmpdir(), "lando-pin-cache-"));
        process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
        try {
          const runPlan = (version: string) =>
            Effect.runPromise(
              Effect.flatMap(AppPlanner, (appPlanner) =>
                planTestLandofile(
                  appPlanner,
                  {
                    name: "myapp",
                    runtime: 4,
                    services: { [ServiceName.make("db")]: { type: `mssql:${version}`, home: false } },
                  },
                  providerLandoCapabilities,
                ),
              ).pipe(
                Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
                Effect.provide(PluginRegistryLayer.layer),
                Effect.provide(AppCacheService.layer),
              ),
            );
          const first = await runPlan("2019");
          const second = await runPlan("2022");
          expect(first.services[ServiceName.make("db")]?.artifact).toEqual({
            kind: "ref",
            ref: "mcr.microsoft.com/mssql/server:2019-latest",
          });
          expect(second.services[ServiceName.make("db")]?.artifact).toEqual({
            kind: "ref",
            ref: "mcr.microsoft.com/mssql/server:2022-latest",
          });
        } finally {
          if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
          else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
          await rm(cacheRoot, { recursive: true, force: true });
        }
      });
    });

    test("does not write an app-plan cache while an unsatisfied version constraint is skipped", async () => {
      await withTempCwd(async (dir) => {
        const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
        const previousSkip = process.env.LANDO_SKIP_VERSION_CONSTRAINT;
        const cacheRoot = await mkdtemp(join(tmpdir(), "lando-skipped-version-plan-cache-"));
        process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
        process.env.LANDO_SKIP_VERSION_CONSTRAINT = "1";
        try {
          const appName = "skip-plan-cache";
          const result = await Effect.runPromise(
            Effect.flatMap(AppPlanner, (appPlanner) =>
              planTestLandofile(
                appPlanner,
                {
                  name: appName,
                  runtime: 4,
                  lando: ">=99",
                  services: { [ServiceName.make("web")]: { type: "node:lts" } },
                },
                providerLandoCapabilities,
              ),
            ).pipe(
              Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
              Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer)),
              Effect.provide(AppCacheService.layer),
            ),
          );

          expect(result.name).toBe(appName);
          expect(await Bun.file(appPlanCachePath(cacheRoot, appName, dir)).exists()).toBe(false);
        } finally {
          if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
          else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
          if (previousSkip === undefined)
            Reflect.deleteProperty(process.env, "LANDO_SKIP_VERSION_CONSTRAINT");
          else process.env.LANDO_SKIP_VERSION_CONSTRAINT = previousSkip;
          await rm(cacheRoot, { recursive: true, force: true });
        }
      });
    });

    test("resolves exact artifact pins, preserves image overrides, and rejects incomplete pins", async () => {
      const basePinnedType = makeLegacyServiceTypeFake({
        id: "fake-db",
        toServicePlan: ({ name, service, provider = ProviderId.make("lando"), metadata }) =>
          makeServicePlanFixture({
            name: ServiceName.make(name),
            type: "fake-db",
            provider,
            artifact: { kind: "ref", ref: service.image ?? "fake-db:latest" },
            environment: {},
            mounts: [],
            endpoints: [],
            routes: [],
            dependsOn: [],
            hostAliases: [],
            metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
            extensions: {},
          }),
      });
      const pinnedType = {
        ...basePinnedType,
        versions: ["1.0", "2.0"],
        artifacts: { "1.0": "registry.example.com/fake-db:1.0-hardened" },
      };
      const registry = {
        ...customPluginRegistry,
        loadServiceType: (id: string) =>
          id === "fake-db"
            ? Effect.succeed(pinnedType)
            : Effect.fail(
                new PluginLoadError({
                  message: `Service type ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
        loadServiceFeature: (id: string) =>
          id === basePinnedType.testFeature.id
            ? Effect.succeed({ definition: basePinnedType.testFeature, pluginId: "test" })
            : Effect.fail(
                new PluginLoadError({
                  message: `Service feature ${id} is not registered.`,
                  pluginName: id,
                  remediation: "Install or register the plugin, then retry.",
                }),
              ),
      };

      await withTempCwd(async () => {
        const exactPin = await Effect.runPromise(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(
              appPlanner,
              {
                name: "myapp",
                runtime: 4,
                services: { [ServiceName.make("db")]: { type: "fake-db:1.0", home: false } },
              },
              providerLandoCapabilities,
            ),
          ).pipe(
            Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
            Effect.provide(Layer.succeed(PluginRegistry, registry)),
          ),
        );
        expect(exactPin.services[ServiceName.make("db")]?.artifact).toEqual({
          kind: "ref",
          ref: "registry.example.com/fake-db:1.0-hardened",
        });

        const imageOverride = await Effect.runPromise(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(
              appPlanner,
              {
                name: "myapp",
                runtime: 4,
                services: {
                  [ServiceName.make("db")]: {
                    type: "fake-db:1.0",
                    image: "registry.example.com/fake-db:custom",
                    home: false,
                  },
                },
              },
              providerLandoCapabilities,
            ),
          ).pipe(
            Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
            Effect.provide(Layer.succeed(PluginRegistry, registry)),
          ),
        );
        expect(imageOverride.services[ServiceName.make("db")]?.artifact).toEqual({
          kind: "ref",
          ref: "registry.example.com/fake-db:custom",
        });

        const missingArtifact = await Effect.runPromiseExit(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(
              appPlanner,
              {
                name: "myapp",
                runtime: 4,
                services: { [ServiceName.make("db")]: { type: "fake-db:2.0", home: false } },
              },
              providerLandoCapabilities,
            ),
          ).pipe(
            Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
            Effect.provide(Layer.succeed(PluginRegistry, registry)),
          ),
        );
        const missingArtifactFailure = expectSomeFailure(missingArtifact);
        expect(missingArtifactFailure).toBeInstanceOf(LandofileValidationError);
        if (!(missingArtifactFailure instanceof LandofileValidationError)) throw missingArtifactFailure;
        expect(missingArtifactFailure.issues[0]?.message).toContain(
          "does not publish an artifact for supported version 2.0",
        );

        const unsupported = await Effect.runPromiseExit(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(
              appPlanner,
              {
                name: "myapp",
                runtime: 4,
                services: { [ServiceName.make("db")]: { type: "fake-db:9.9" } },
              },
              providerLandoCapabilities,
            ),
          ).pipe(
            Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
            Effect.provide(Layer.succeed(PluginRegistry, registry)),
          ),
        );
        const failure = expectSomeFailure(unsupported);
        expect(failure).toBeInstanceOf(LandofileValidationError);
        if (!(failure instanceof LandofileValidationError)) throw failure;
        expect(failure.issues[0]?.message).toContain("unsupported version");
      });
    });
  });

  test("rejects a required dependency whose target service is absent", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "missing-required-dependency",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { db: { condition: "service_started", required: true } },
        },
      },
    });

    // When
    const exit = await planExitWithCustomRegistry(landofile);

    // Then
    const failure = expectSomeFailure(exit);
    expect(failure).toBeInstanceOf(LandofileValidationError);
    if (failure instanceof LandofileValidationError) {
      expect(failure._tag).toBe("LandofileValidationError");
      expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
        "services.web.depends_on",
      ]);
      expect(failure.message).toContain(
        "Service web depends on missing service db with condition service_started.",
      );
      expect(failure.message).toContain("Add service db to services or set required: false");
    }
  });

  test("preserves an optional dependency whose target service is absent", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "missing-optional-dependency",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { db: { condition: "service_completed_successfully", required: false } },
        },
      },
    });

    // When
    const appPlan = await planWithCustomRegistry(landofile);

    // Then
    expect(appPlan.services[ServiceName.make("web")]?.dependsOn).toEqual([
      {
        service: ServiceName.make("db"),
        condition: "service_completed_successfully",
        required: false,
      },
    ]);
  });

  test("rejects a required service_healthy dependency on a target without a healthcheck", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "required-unhealthy-dependency",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { db: { condition: "service_healthy", required: true } },
        },
        db: { type: "appmount-only", home: false },
      },
    });

    // When
    const exit = await planExitWithCustomRegistry(landofile);

    // Then
    const failure = expectSomeFailure(exit);
    expect(failure).toBeInstanceOf(LandofileValidationError);
    if (failure instanceof LandofileValidationError) {
      expect(failure._tag).toBe("LandofileValidationError");
      expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
        "services.web.depends_on",
      ]);
      expect(failure.message).toContain(
        "Service web depends on service db with condition service_healthy, but service db has no enabled readiness probe.",
      );
    }
  });

  test("rejects an optional service_healthy dependency on a target with healthcheck kind none", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "optional-disabled-healthcheck-dependency",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { db: { condition: "service_healthy", required: false } },
        },
        db: { type: "appmount-only", home: false, healthcheck: { disable: true } },
      },
    });

    // When
    const exit = await planExitWithCustomRegistry(landofile);

    // Then
    const failure = expectSomeFailure(exit);
    expect(failure).toBeInstanceOf(LandofileValidationError);
    if (failure instanceof LandofileValidationError) {
      expect(failure._tag).toBe("LandofileValidationError");
      expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
        "services.web.depends_on",
      ]);
      expect(failure.message).toContain(
        "Service web depends on service db with condition service_healthy, but service db has no enabled readiness probe.",
      );
      expect(failure.message).toContain(
        "Setting required: false only allows the dependency to be missing or fail; it does not make an unsatisfiable condition valid.",
      );
    }
  });

  test("rejects a dependency cycle closed by an optional edge", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "optional-dependency-cycle",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { db: { condition: "service_started", required: true } },
        },
        db: {
          type: "appmount-only",
          home: false,
          depends_on: { web: { condition: "service_completed_successfully", required: false } },
        },
      },
    });

    // When
    const exit = await planExitWithCustomRegistry(landofile);

    // Then
    const failure = expectSomeFailure(exit);
    expect(failure).toBeInstanceOf(LandofileValidationError);
    if (failure instanceof LandofileValidationError) {
      expect(failure._tag).toBe("LandofileValidationError");
      expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
        "services.db.depends_on",
      ]);
      expect(failure.message).toContain(
        "web --[service_started]--> db --[service_completed_successfully]--> web",
      );
      expect(failure.message).toContain(
        "Remove or redirect one dependency edge; required: false does not break a dependency cycle.",
      );
    }
  });

  test("rejects a service dependency on itself", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "self-dependency-cycle",
      runtime: 4,
      services: {
        web: {
          type: "appmount-only",
          home: false,
          depends_on: { web: { condition: "service_started", required: true } },
        },
      },
    });

    // When
    const exit = await planExitWithCustomRegistry(landofile);

    // Then
    const failure = expectSomeFailure(exit);
    expect(failure).toBeInstanceOf(LandofileValidationError);
    if (failure instanceof LandofileValidationError) {
      expect(failure._tag).toBe("LandofileValidationError");
      expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
        "services.web.depends_on",
      ]);
      expect(failure.message).toContain("web --[service_started]--> web");
      expect(failure.message).toContain(
        "Remove or redirect one dependency edge; required: false does not break a dependency cycle.",
      );
    }
  });

  test("validates dependency conditions in a pre-seeded cached plan", async () => {
    await withTempCwd(async (appRoot) => {
      // Given
      const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-invalid-dependency-cache-")));
      process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
      const appName = "cached-invalid-dependency";
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: appName,
        runtime: 4,
        services: { web: { type: "appmount-only", home: false } },
      });
      const plannerLayer = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            AppCacheService.layer,
            Layer.succeed(PluginRegistry, customPluginRegistry),
            pathsServiceLayer(),
          ),
        ),
      );

      try {
        const validPlan = await Effect.runPromise(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(appPlanner, landofile, providerLandoCapabilities),
          ).pipe(Effect.provide(plannerLayer)),
        );
        const cachedBytes = await readFile(appPlanCachePath(cacheRoot, appName, appRoot));
        const cachedPayload = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String }))(
          deserialize(cachedBytes.subarray(APP_PLAN_CACHE_HEADER_BYTES)),
        );
        const web = validPlan.services[ServiceName.make("web")];
        if (web === undefined) throw new Error("Expected cached web service plan");
        const invalidPlan = makeExecutableAppPlanFixture({
          ...validPlan,
          services: {
            ...validPlan.services,
            [ServiceName.make("web")]: makeServicePlanFixture({
              ...web,
              dependsOn: [{ service: ServiceName.make("db"), condition: "service_started", required: true }],
            }),
          },
          primaryService: validPlan.primaryService,
        });
        await Effect.runPromise(
          writeCachedAppPlan({
            cacheRoot,
            appName,
            appRoot,
            key: cachedPayload.key,
            plan: invalidPlan,
          }).pipe(Effect.provide(AppCacheService.layer)),
        );

        // When
        const exit = await Effect.runPromiseExit(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(appPlanner, landofile, providerLandoCapabilities),
          ).pipe(Effect.provide(plannerLayer)),
        );

        // Then
        const failure = expectSomeFailure(exit);
        expect(failure).toBeInstanceOf(LandofileValidationError);
        if (failure instanceof LandofileValidationError) {
          expect(failure._tag).toBe("LandofileValidationError");
          expect(failure.issues.map((issue) => formatValidationIssuePath(issue.path))).toEqual([
            "services.web.depends_on",
          ]);
          expect(failure.message).toContain(
            "Service web depends on missing service db with condition service_started.",
          );
          expect(failure.message).toContain("Add service db to services or set required: false");
        }
      } finally {
        if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
        else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });
});

const allKnobEncodedService = {
  image: "node:lts",
  restart: "unless-stopped",
  cap_add: "NET_ADMIN",
  cap_drop: ["MKNOD"],
  privileged: true,
  devices: ["/dev/fuse:/dev/fuse:rwm"],
  ulimits: { nofile: 4096 },
  sysctls: ["net.core.somaxconn=1024"],
  tmpfs: "/run",
  shm_size: "64m",
  dns: "1.1.1.1",
  dns_search: ["example.test"],
  dns_opt: ["ndots:2"],
  extra_hosts: ["host.docker.internal:host-gateway"],
  init: true,
  stop_signal: "SIGTERM",
  stop_grace_period: "30s",
  security_opt: ["no-new-privileges:true"],
  group_add: ["docker"],
  read_only: true,
  platform: "linux/amd64",
  pull_policy: "always",
  logging: { driver: "json-file", options: { "max-size": "10m" } },
  gpus: "all",
  deploy: { resources: { limits: { cpus: "0.5", memory: "512m", pids: 100 } } },
} as const;

const allKnobLandofile = Schema.decodeUnknownSync(LandofileShape)({
  name: "allknobs",
  runtime: 4,
  services: { web: { ...allKnobEncodedService, home: false } },
});

const allKnobServiceConfig = allKnobLandofile.services?.[ServiceName.make("web")] as Record<string, unknown>;

const allKnobExtensionKeys = Object.keys(allKnobEncodedService).filter(
  (key) => key !== "image" && key !== "tmpfs" && key !== "init" && key !== "pull_policy",
);

const allKnobCapabilities: ProviderCapabilities = {
  ...providerLandoCapabilities,
  composeKnobs: {
    supported: [
      "restart",
      "cap_add",
      "cap_drop",
      "privileged",
      "devices",
      "ulimits",
      "sysctls",
      "shm_size",
      "dns",
      "dns_search",
      "dns_opt",
      "extra_hosts",
      "stop_signal",
      "stop_grace_period",
      "security_opt",
      "group_add",
      "read_only",
      "platform",
      "logging",
      "gpus",
      "deploy.resources",
      "deploy.resources.reservations.devices",
    ],
  },
};

describe("Compose runtime knobs", () => {
  test("Given authored Compose runtime knobs, when the app is planned, then they reach the service plan compose extension", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "knobapp",
      runtime: 4,
      services: { web: { image: "node:lts", home: false, restart: "unless-stopped", shm_size: "64m" } },
    });

    await withTempCwd(async () => {
      // When
      const appPlan = await plan(landofile, allKnobCapabilities);

      // Then
      expect(appPlan.services[ServiceName.make("web")]?.extensions.compose).toMatchObject({
        restart: "unless-stopped",
        shm_size: 67_108_864,
      });
    });
  });

  test("Given every preserved knob key, when the app is planned twice, then each canonicalized value survives byte-identically", async () => {
    await withTempCwd(async () => {
      // When
      const first = await plan(allKnobLandofile, allKnobCapabilities);
      const second = await plan(allKnobLandofile, allKnobCapabilities);
      const compose = first.services[ServiceName.make("web")]?.extensions.compose as
        | Record<string, unknown>
        | undefined;

      // Then
      expect(Object.keys(compose ?? {}).sort()).toEqual([...allKnobExtensionKeys].sort());
      expect(first.services[ServiceName.make("web")]?.init).toBe(true);
      expect(first.services[ServiceName.make("web")]?.pullPolicy).toBe("always");
      for (const key of allKnobExtensionKeys) {
        expect(JSON.stringify(compose?.[key])).toBe(JSON.stringify(allKnobServiceConfig[key]));
      }
      expect(JSON.stringify(second.services[ServiceName.make("web")]?.extensions.compose)).toBe(
        JSON.stringify(compose),
      );
    });
  });

  const knobLandofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "knobapp",
    runtime: 4,
    services: { web: { image: "node:lts", home: false, restart: "unless-stopped", shm_size: "64m" } },
  });

  test("Given the partial test-provider declaration, when only supported knobs are planned, then planning succeeds", async () => {
    await withTempCwd(async () => {
      // When
      const appPlan = await plan(knobLandofile, TestRuntimeProvider.capabilities);

      // Then
      expect(appPlan.services[ServiceName.make("web")]?.extensions.compose).toMatchObject({
        restart: "unless-stopped",
        shm_size: 67_108_864,
      });
    });
  });

  test("Given a provider that omits a used knob, when the app is planned, then planning fails naming the service and knob", async () => {
    const unsupportedKnobLandofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "knobapp",
      runtime: 4,
      services: { web: { image: "node:lts", home: false, restart: "unless-stopped", read_only: true } },
    });

    await withTempCwd(async () => {
      // When
      const exit = await planExit(unsupportedKnobLandofile, TestRuntimeProvider.capabilities);

      // Then
      const failure = expectSomeFailure(exit);
      expect(failure).toBeInstanceOf(CapabilityError);
      expect(failure).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        key: "read_only",
        capability: "composeSpec",
        providerId: "lando",
      });
      expect(failure instanceof CapabilityError ? failure.remediation : undefined).toContain("read_only");
    });
  });

  test("Given a native provider with no knob declaration, when a knob is used, then planning fails closed", async () => {
    await withTempCwd(async () => {
      // When
      const exit = await planExit(knobLandofile, providerLandoCapabilities);

      // Then
      expect(expectSomeFailure(exit)).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        key: "restart",
        capability: "composeSpec",
      });
    });
  });

  test("Given a portable provider that declares knobs, when a knob is used, then the tier gate still rejects it", async () => {
    await withTempCwd(async () => {
      // When
      const exit = await planExit(knobLandofile, {
        ...providerLandoCapabilities,
        composeSpec: "portable",
        composeKnobs: { supported: ["restart", "shm_size"] },
      });

      // Then
      expect(expectSomeFailure(exit)).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        key: "restart",
        capability: "composeSpec",
      });
    });
  });

  const knobInjectingServiceType = makeLegacyServiceTypeFake({
    id: "knob-injecting",
    toServicePlan: ({ name, provider = ProviderId.make("lando"), metadata }) =>
      makeServicePlanFixture({
        name: ServiceName.make(name),
        type: "knob-injecting",
        artifact: { kind: "ref", ref: "alpine:3.22" },
        provider,
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
        extensions: { compose: { read_only: true } },
      }),
  });

  const injectedLandofile: LandofileShape = {
    name: "injected-knobs",
    runtime: 4,
    services: { [ServiceName.make("web")]: { type: "knob-injecting", home: false } },
  };

  const knobInjectingRegistry = {
    ...registryWithServiceType(knobInjectingServiceType),
    loadServiceFeature: (id: string, requestedBy: string) =>
      id === knobInjectingServiceType.testFeature.id
        ? Effect.succeed({ definition: knobInjectingServiceType.testFeature, pluginId: "test" })
        : customPluginRegistry.loadServiceFeature(id, requestedBy),
  };

  const planInjectedExit = (providerCapabilities: ProviderCapabilities) =>
    Effect.runPromiseExit(
      Effect.flatMap(AppPlanner, (appPlanner) =>
        planTestLandofile(appPlanner, injectedLandofile, providerCapabilities),
      ).pipe(
        Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
        Effect.provide(Layer.succeed(PluginRegistry, knobInjectingRegistry)),
      ),
    );

  test("Given a knob injected by a plugin rather than authored, when the app is planned, then it is still capability-gated", async () => {
    await withTempCwd(async () => {
      // When
      const exit = await planInjectedExit(providerLandoCapabilities);

      // Then
      expect(expectSomeFailure(exit)).toMatchObject({
        _tag: "CapabilityError",
        service: "web",
        key: "read_only",
        capability: "composeSpec",
      });
    });
  });

  test("Given a provider declaring the injected knob, when the app is planned, then planning succeeds", async () => {
    await withTempCwd(async () => {
      // When
      const exit = await planInjectedExit(allKnobCapabilities);

      // Then
      expect(Exit.isSuccess(exit)).toBe(true);
    });
  });

  test("Given a plan cached under a permissive provider, when a restrictive provider replans, then the cached plan does not bypass the gate", async () => {
    await withTempCwd(async () => {
      // Given
      const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-knob-cache-root-")));
      process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
      const cachedLayer = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            AppCacheService.layer,
            BunFileSystem.layer,
            PluginRegistryLayer.layer,
            pathsServiceLayer(),
          ),
        ),
      );
      const runPlan = (providerCapabilities: ProviderCapabilities) =>
        Effect.runPromiseExit(
          Effect.flatMap(AppPlanner, (appPlanner) =>
            planTestLandofile(appPlanner, knobLandofile, providerCapabilities),
          ).pipe(Effect.provide(cachedLayer)),
        );

      try {
        const first = await runPlan(allKnobCapabilities);
        const second = await runPlan(allKnobCapabilities);

        // The second permissive run must be served from the cache, otherwise the
        // restrictive run below would never exercise the cached-plan path.
        expect(Exit.isSuccess(first) && Exit.isSuccess(second)).toBe(true);
        if (Exit.isSuccess(first) && Exit.isSuccess(second)) {
          expect(second.value.metadata.resolvedAt).toEqual(first.value.metadata.resolvedAt);
        }
        await readFile(appPlanCachePath(cacheRoot, "knobapp", process.cwd()));

        // When
        const restrictive = await runPlan({
          ...providerLandoCapabilities,
          composeKnobs: { supported: ["restart"] },
        });

        // Then
        expect(expectSomeFailure(restrictive)).toMatchObject({
          _tag: "CapabilityError",
          service: "web",
          key: "shm_size",
          capability: "composeSpec",
          providerId: "lando",
        });
      } finally {
        if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
        else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
