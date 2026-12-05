import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  rebuildApp,
  renderRebuildAppResult,
  restartApp,
  startApp,
  stopApp,
} from "@lando/core/cli/operations";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/core/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  EventService,
  type LandoEvent,
  LandofileService,
  PathsService,
  PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/core/services";
import { makeTestStateStore } from "@lando/core/testing";
import * as GlobalAppServiceLayer from "@lando/engine/global-app/service";
import * as BuildOrchestratorLayer from "@lando/engine/services/build-orchestrator";
import * as LandoConfigService from "@lando/engine/services/config";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import type { AppSelector, BringDownOptions, RuntimeProviderShape } from "@lando/sdk/services";
import { ContainerHelperAssets } from "@lando/sdk/services";
import { TestRouterService, TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as StateStoreLayer from "@lando/state-store/service";
import { DateTime, Effect, Layer, Stream } from "effect";
import * as BunShellRunner from "../_support/shell-runner.ts";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

import "../../src/runtime/engine-composition.ts";
import * as TestLandofileLayers from "../_support/landofile-layer.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");
const providerId = ProviderId.make("lando");
const shellRunnerLive = BunShellRunner.layer(() => {
  throw new TypeError("Interactive shell IO is not used by rebuild scenarios.");
});

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const capabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "lando",
  hostReachability: "emulated",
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
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "portable",
  providerExtensions: [],
};

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "rebuild.scenario.test",
  runtime: 4 as const,
};

const servicePlan = (name: string): ServicePlan => ({
  name: ServiceName.make(name),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "server.js"],
  environment: {},
  mounts: [],
  endpoints:
    name === "web"
      ? [
          {
            kind: "published",
            port: 3000,
            protocol: "http",
            name: "http",
            publication: { hostPort: 3000 },
          },
        ]
      : [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const web = servicePlan("web");
const testAppRoot = mkdtempSync(join(tmpdir(), "lando-rebuild-app-root-"));
afterAll(() => rmSync(testAppRoot, { recursive: true, force: true }));

const plan: AppPlan = {
  id: AppId.make("test-rebuild"),
  name: "test-rebuild",
  slug: "test-rebuild",
  root: AbsolutePath.make(testAppRoot),
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const database = servicePlan("database");
const api: ServicePlan = {
  ...servicePlan("api"),
  dependsOn: [{ service: database.name, condition: "service_started", required: true }],
};
const dependent: ServicePlan = {
  ...servicePlan("dependent"),
  dependsOn: [{ service: api.name, condition: "service_started", required: true }],
};
const unrelated = servicePlan("unrelated");
const scopedPlan: AppPlan = {
  ...plan,
  services: {
    [api.name]: api,
    [database.name]: database,
    [dependent.name]: dependent,
    [unrelated.name]: unrelated,
  },
};

const planWithAppBuild: AppPlan = {
  ...plan,
  services: {
    [web.name]: {
      ...web,
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [{ id: "install", phase: "app", command: { command: ["bun", "install"] } }],
        },
      },
    },
  },
};

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-rebuild-scenario-")));
  const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  try {
    process.env.LANDO_USER_CACHE_ROOT = join(dir, "cache");
    process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
    await mkdir(process.env.LANDO_USER_CACHE_ROOT, { recursive: true });
    await mkdir(process.env.LANDO_USER_DATA_ROOT, { recursive: true });
    return await run(dir);
  } finally {
    if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
    if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = async (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

const requiredStartServicesLayer = Layer.mergeAll(
  environmentResolverLayer(),
  Layer.succeed(
    ContainerHelperAssets,
    ContainerHelperAssets.of({ resolve: () => Effect.die("unused container helper") }),
  ),
  PrivateFileAccessService.layer,
  TestLandofileLayers.layerTransactionGuard,
  LandoConfigService.layer,
  BunFileSystem.layer,
  GlobalAppServiceLayer.layer.pipe(
    Layer.provide(Layer.mergeAll(LandoConfigService.layer, BunFileSystem.layer)),
  ),
  Layer.succeed(
    PluginRegistry,
    PluginRegistry.of({
      list: Effect.succeed([]),
      load: () => Effect.die("not used"),
      loadServiceType: () => Effect.die("not used"),
      loadServiceFeature: () => Effect.die("not used"),
      loadAppFeature: () => Effect.die("not used"),
    }),
  ),
  Layer.succeed(RedactionService, makeRedactionService()),
  Layer.succeed(RouterService, RouterService.of(TestRouterService)),
  shellRunnerLive,
);

const makeRebuildLayer = (plannedApp: AppPlan = plan) => {
  const lifecycleOrder: string[] = [];
  const destroyCalls: Array<{ readonly target: AppSelector; readonly options: BringDownOptions }> = [];
  const applyCalls: Array<{
    readonly reconcile: boolean;
    readonly services: ReadonlyArray<string>;
    readonly recordedServices: ReadonlyArray<string>;
  }> = [];
  const recordedPlans: AppPlan[] = [];
  const stopCalls: ServiceName[] = [];
  const buildAppCalls: Array<{ readonly force: boolean; readonly services: ReadonlyArray<string> }> = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: "lando",
    displayName: "Lando Runtime Provider",
    version: "0.0.0",
    capabilities,
    apply: (appliedPlan, options) =>
      Effect.sync(() => {
        lifecycleOrder.push("apply");
        recordedPlans.push(options.recordedPlan ?? appliedPlan);
        applyCalls.push({
          reconcile: options.reconcile ?? false,
          services: Object.keys(appliedPlan.services),
          recordedServices: Object.keys((options.recordedPlan ?? appliedPlan).services),
        });
      }).pipe(Effect.as({ changed: true })),
    list: () =>
      Effect.succeed(
        Object.values(plannedApp.services).map((service) => ({
          app: plannedApp.id,
          appRoot: plannedApp.identity?.appRoot ?? plannedApp.root,
          service: service.name,
          providerId: plannedApp.provider,
          containerId: `cid-${String(service.name)}`,
          status: "running" as const,
          publications: { status: "unknown" as const },
        })),
      ),
    bringDownObserved: (observed) =>
      Effect.sync(() => {
        lifecycleOrder.push(`stop:${String(observed.service)}`);
        stopCalls.push(observed.service);
        return { service: observed.service, action: "stopped" as const };
      }),
    bringDown: (target, options) =>
      Effect.sync(() => {
        lifecycleOrder.push("destroy");
        destroyCalls.push({ target, options });
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
    inspect: (target) =>
      Effect.succeed({
        app: plannedApp.id,
        service: target.service,
        providerId,
        status: "running",
        publications: {
          status: "present",
          bindings: [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 3000 }],
        },
      }),
  };

  const layer = Layer.mergeAll(
    PrivateFileAccessService.layer,
    stateStoreLayer,
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(literalLandofile({ name: "test-rebuild", services: {} }, plannedApp.root)),
      }),
    ),
    makeTestStateStore().layer,
    Layer.succeed(PathsService, makeLandoPaths()),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plannedApp)) })),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (appPlan) =>
          Effect.succeed({
            ...appPlan,
            services: {
              ...appPlan.services,
              ...(appPlan.services[api.name] === undefined
                ? {}
                : {
                    [api.name]: {
                      ...appPlan.services[api.name],
                      artifact: { kind: "ref" as const, ref: "api:new-built-artifact" },
                    },
                  }),
            },
          }),
        buildApp: (appPlan, options) =>
          Effect.sync(() => {
            buildAppCalls.push({ force: options?.force === true, services: Object.keys(appPlan.services) });
          }),
      }),
    ),
    requiredStartServicesLayer,
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        resolveAppliedPlan: (root) => Effect.succeed(root === plannedApp.root ? plannedApp : undefined),
        resolveTeardownEvidence: (root) =>
          Effect.succeed(
            root === plannedApp.root
              ? { kind: "applied" as const, plan: plannedApp }
              : { kind: "absent" as const },
          ),
        list: Effect.succeed([providerId]),
        capabilities: Effect.succeed(capabilities),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) => Effect.sync(() => void lifecycleOrder.push(event._tag)),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
  );

  return { layer, destroyCalls, applyCalls, recordedPlans, stopCalls, buildAppCalls, lifecycleOrder };
};

const makeCachedBuildLayer = () => {
  let appBuildCalls = 0;
  let containerGeneration = 1;
  let applied: AppPlan | undefined;
  const events: LandoEvent[] = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: "lando",
    capabilities,
    apply: (plan) =>
      Effect.sync(() => {
        applied = { ...plan, identity: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) } };
        return { changed: true };
      }),
    // Stop keeps the container, so its id and the app-step results bound to it survive; removal
    // replaces it on the next start.
    bringDown: (_target, options) =>
      Effect.sync(() => {
        if (options.containers === "stop")
          return {
            kind: "stopped" as const,
            containers: [
              {
                service: ServiceName.make("web"),
                containerId: `web-${containerGeneration}`,
                action: "stopped" as const,
              },
            ],
          };
        containerGeneration += 1;
        applied = undefined;
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
    inspect: (target) =>
      Effect.succeed({
        app: planWithAppBuild.id,
        service: target.service,
        containerId: `web-${containerGeneration}`,
        providerId,
        status: "running",
        publications: {
          status: "present",
          bindings: [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 3000 }],
        },
      }),
    execStream: () => {
      appBuildCalls += 1;
      return Stream.make({ exitCode: 0 });
    },
  };
  const paths = Layer.succeed(PathsService, makeLandoPaths());
  const registry = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      resolveAppliedPlan: () => Effect.sync(() => applied),
      resolveTeardownEvidence: () =>
        Effect.sync(() =>
          applied === undefined ? { kind: "absent" as const } : { kind: "applied" as const, plan: applied },
        ),
      appliedPlansFor: () => Effect.sync(() => (applied === undefined ? [] : [applied])),
      list: Effect.succeed([providerId]),
      capabilities: Effect.succeed(capabilities),
      select: () => Effect.succeed(provider),
    }),
  );
  const eventService = Layer.succeed(
    EventService,
    EventService.of({
      publish: (event) => Effect.sync(() => void events.push(event)),
      subscribe: () => Stream.empty,
      subscribeQueue: Effect.die("not used"),
      waitFor: () => Effect.die("not used"),
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.die("not used"),
      query: () => Effect.die("not used"),
    }),
  );
  const dependencies = Layer.mergeAll(
    PrivateFileAccessService.layer,
    paths,
    registry,
    eventService,
    stateStoreLayer,
    requiredStartServicesLayer,
  );
  const layer = Layer.mergeAll(
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(
          literalLandofile({ name: "test-rebuild", services: {} }, planWithAppBuild.root),
        ),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(planWithAppBuild)) }),
    ),
    dependencies,
    BuildOrchestratorLayer.layer.pipe(Layer.provide(dependencies)),
  );
  return { layer, appBuildCalls: () => appBuildCalls, events };
};

describe("lando rebuild", () => {
  test("stops the old containers, then re-applies with reconcile=true and lists services rebuilt", async () => {
    const harness = makeRebuildLayer();
    const result = await Effect.runPromise(rebuildApp().pipe(Effect.provide(harness.layer)));

    expect(harness.destroyCalls).toHaveLength(1);
    expect(harness.destroyCalls[0]?.options).toEqual({ containers: "stop" });
    expect(harness.applyCalls).toEqual([{ reconcile: true, services: ["web"], recordedServices: ["web"] }]);
    expect(
      harness.lifecycleOrder.filter((entry) =>
        ["pre-rebuild", "destroy", "apply", "post-rebuild"].includes(entry),
      ),
    ).toEqual(["pre-rebuild", "destroy", "apply", "post-rebuild"]);
    expect(result.servicesRebuilt).toEqual(["web"]);
    expect(renderRebuildAppResult(result)).toBe(
      "rebuilt: test-rebuild - web (running) Host: http://localhost:3000 App Network: http://web:3000",
    );
  });

  test("rebuilds selected services and transitive prerequisites without touching dependents or unrelated services", async () => {
    // Given
    const harness = makeRebuildLayer(scopedPlan);

    // When
    const result = await Effect.runPromise(
      rebuildApp({ services: [api.name, api.name] }).pipe(Effect.provide(harness.layer)),
    );

    // Then
    expect(harness.destroyCalls).toEqual([]);
    expect(harness.stopCalls).toEqual([api.name, database.name]);
    expect(harness.applyCalls).toEqual([
      {
        reconcile: true,
        services: ["database", "api"],
        recordedServices: ["database", "api"],
      },
    ]);
    expect(harness.recordedPlans[0]?.services[api.name]?.artifact).toEqual({
      kind: "ref",
      ref: "api:new-built-artifact",
    });
    expect(harness.recordedPlans[0]?.routes).toEqual(scopedPlan.routes);
    expect(harness.buildAppCalls).toEqual([{ force: true, services: ["database", "api"] }]);
    expect(result.servicesRebuilt).toEqual(["database", "api"]);
  });

  test("ignores absent optional prerequisites without hanging", async () => {
    const optionalPlan: AppPlan = {
      ...scopedPlan,
      services: {
        ...scopedPlan.services,
        [api.name]: {
          ...api,
          dependsOn: [
            ...api.dependsOn,
            { service: ServiceName.make("optional-cache"), condition: "service_started", required: false },
          ],
        },
      },
    };
    const harness = makeRebuildLayer(optionalPlan);

    const result = await Effect.runPromise(
      rebuildApp({ services: [api.name] }).pipe(Effect.provide(harness.layer)),
    );

    expect(result.servicesRebuilt).toEqual(["database", "api"]);
  });

  test("validates every requested rebuild service before provider action", async () => {
    // Given
    const harness = makeRebuildLayer(scopedPlan);

    // When
    const error = await Effect.runPromise(
      rebuildApp({ services: [api.name, ServiceName.make("missing")] }).pipe(
        Effect.provide(harness.layer),
        Effect.flip,
      ),
    );

    // Then
    expect(error._tag).toBe("ServiceNotFoundError");
    expect(harness.destroyCalls).toEqual([]);
    expect(harness.stopCalls).toEqual([]);
    expect(harness.applyCalls).toEqual([]);
    expect(harness.buildAppCalls).toEqual([]);
  });

  test("rejects an inherited constructor service before provider action", async () => {
    // Given
    const harness = makeRebuildLayer(scopedPlan);

    // When
    const error = await Effect.runPromise(
      rebuildApp({ services: [ServiceName.make("constructor")] }).pipe(
        Effect.provide(harness.layer),
        Effect.flip,
      ),
    );

    // Then
    expect(error._tag).toBe("ServiceNotFoundError");
    expect(harness.stopCalls).toEqual([]);
    expect(harness.applyCalls).toEqual([]);
    expect(harness.destroyCalls).toEqual([]);
  });

  test("reruns cached app build steps after a successful start", async () => {
    await withTempCwd(async () => {
      // Given
      const harness = makeCachedBuildLayer();
      await Effect.runPromise(startApp().pipe(Effect.provide(harness.layer)));
      expect(harness.appBuildCalls()).toBe(1);

      // When
      await Effect.runPromise(rebuildApp().pipe(Effect.provide(harness.layer)));

      // Then
      expect(harness.appBuildCalls()).toBe(2);
    });
  });

  test("keeps plain start cached after a successful start", async () => {
    await withTempCwd(async () => {
      // Given
      const harness = makeCachedBuildLayer();
      await Effect.runPromise(startApp().pipe(Effect.provide(harness.layer)));

      // When
      await Effect.runPromise(startApp().pipe(Effect.provide(harness.layer)));

      // Then
      expect(harness.appBuildCalls()).toBe(1);
      const skips = harness.events.filter((event) => event._tag === "build-step-skip");
      expect(skips).toContainEqual(expect.objectContaining({ reason: "up-to-date", cached: true }));
    });
  });

  test("keeps app build steps cached across stop and start, since stop keeps their container", async () => {
    await withTempCwd(async () => {
      const harness = makeCachedBuildLayer();
      await Effect.runPromise(startApp().pipe(Effect.provide(harness.layer)));

      await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));
      await Effect.runPromise(startApp().pipe(Effect.provide(harness.layer)));

      expect(harness.appBuildCalls()).toBe(1);
    });
  });

  test("keeps app build steps cached across a bare restart", async () => {
    await withTempCwd(async () => {
      const harness = makeCachedBuildLayer();
      await Effect.runPromise(startApp().pipe(Effect.provide(harness.layer)));

      await Effect.runPromise(restartApp().pipe(Effect.provide(harness.layer)));

      expect(harness.appBuildCalls()).toBe(1);
    });
  });

  test("fails outside an app directory with init remediation", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["rebuild", "--yes"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("No .lando.yml or .lando.ts found");
      expect(result.stderr).toContain("lando init");
    });
  });
});

import { currentTestPlan, environmentResolverLayer, literalLandofile } from "../_support/value-contracts.ts";
