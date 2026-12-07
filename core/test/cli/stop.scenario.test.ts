import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";

import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderStopAppResult, stopApp } from "@lando/core/cli/operations";
import { FileSyncStopError, ProviderUnavailableError } from "@lando/core/errors";
import type { FileSyncSessionInfo } from "@lando/core/schema";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  FileSyncSessionRef,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/core/schema";
import {
  AppPlanner,
  EventService,
  FileSyncEngine,
  LandofileService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/core/services";
import { makeTestStateStore } from "@lando/core/testing";
import { FileSyncResolver } from "@lando/engine/plugins/file-sync-resolver";
import * as BunFileSystemLayer from "@lando/engine/services/file-system";
import { makeLandoPaths } from "@lando/paths";
import { DateTime, Effect, Layer, Stream } from "effect";
import { layerTransactionGuard } from "../_support/landofile-layer.ts";

const testStateStoreLayer = Layer.merge(
  layerTransactionGuard,
  Layer.succeed(StateStore, makeTestStateStore().service),
);

import type {
  AppSelector,
  AppliedFileSyncInspection,
  BringDownOptions,
  FileSyncEngineShape,
  RuntimeProviderShape,
} from "@lando/sdk/services";
import { TestRouterService, TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");
const providerId = ProviderId.make("lando");

const ownerKey = (root: string): string => createHash("sha256").update(`owner\0${root}`).digest("hex");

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
  source: "stop.scenario.test",
  runtime: 4 as const,
};

const servicePlan = (name: "web" | "database"): ServicePlan => ({
  name: ServiceName.make(name),
  type: name === "web" ? "node" : "postgres",
  provider: providerId,
  artifact: { kind: "ref", ref: name === "web" ? "node:22-alpine" : "postgres:16-alpine" },
  command: name === "web" ? ["node", "server.js"] : ["postgres"],
  environment: {},
  mounts:
    name === "database"
      ? [
          {
            type: "volume",
            store: "test_stop_database_data",
            target: PortablePath.make("/var/lib/postgresql/data"),
            readOnly: false,
          },
        ]
      : [],
  endpoints:
    name === "web"
      ? [{ kind: "internal" as const, port: 3000, protocol: "http" as const, name: "http" }]
      : [{ kind: "internal" as const, port: 5432, protocol: "tcp" as const, name: "database" }],
  routes: [],
  dependsOn:
    name === "web"
      ? [{ service: ServiceName.make("database"), condition: "service_started", required: true }]
      : [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const web = servicePlan("web");
const database = servicePlan("database");
const testAppRoot = mkdtempSync(join(tmpdir(), "lando-stop-app-root-"));
afterAll(() => rmSync(testAppRoot, { recursive: true, force: true }));

const plan: AppPlan = {
  id: AppId.make("test-stop"),
  name: "test-stop",
  slug: "test-stop",
  root: AbsolutePath.make(testAppRoot),
  provider: providerId,
  services: { [web.name]: web, [database.name]: database },
  routes: [],
  stores: [{ kind: "data" as const, name: "test_stop_database_data", scope: "app" as const }],
  fileSync: [],
  metadata,
  extensions: {},
};

const testSessionSpec = (mountKey: string) => ({
  app: { kind: "user" as const, id: plan.id, root: plan.root },
  service: web.name,
  mountKey,
  source: plan.root,
  target: { _tag: "volume" as const, name: `${plan.name}-web-${mountKey}`, path: PortablePath.make("/app") },
  mode: "two-way-safe" as const,
  excludes: [],
});

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-stop-scenario-")));
  try {
    return await run(dir);
  } finally {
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

const makeStopLayer = (
  plannedApp: AppPlan = plan,
  options: {
    readonly pathsService?: ReturnType<typeof makeLandoPaths>;
    readonly appliedFileSync?: AppliedFileSyncInspection;
    readonly idle?: boolean;
  } = {},
) => {
  const currentPlan = currentTestPlan(plannedApp);
  const events: string[] = [];
  const publishedEvents: Array<{ readonly _tag: string; readonly [key: string]: unknown }> = [];
  const destroyCalls: Array<{ readonly target: AppSelector; readonly options: BringDownOptions }> = [];
  const stopped = new Set<ServiceName>();
  const volumes = new Set(plannedApp.stores.map((store) => store.name));
  const appliedFileSync = options.appliedFileSync;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: "lando",
    displayName: "Lando Runtime Provider",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    ...(appliedFileSync === undefined
      ? {}
      : { inspectAppliedFileSync: () => Effect.succeed(appliedFileSync) }),
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: options.idle ? "idle" : "running" }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "buildArtifact",
          message: "unavailable",
          remediation: "Install or start the `lando` provider and confirm it can perform `buildArtifact`.",
        }),
      ),
    pullArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "pullArtifact",
          message: "unavailable",
          remediation: "Install or start the `lando` provider and confirm it can perform `pullArtifact`.",
        }),
      ),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: (target, options) =>
      Effect.sync(() => {
        destroyCalls.push({ target, options });
        if (options.containers === "remove")
          return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        const containers = Object.values(plannedApp.services)
          .reverse()
          .map((service) => ({
            service: service.name,
            containerId: `${service.name}-container`,
            action: stopped.has(service.name) ? ("already-stopped" as const) : ("stopped" as const),
          }));
        for (const service of Object.values(plannedApp.services)) stopped.add(service.name);
        return { kind: "stopped" as const, containers };
      }),
    exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    execStream: () => Stream.die("not used"),
    run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    logs: () => Stream.die("not used"),
    inspect: (target) =>
      Effect.succeed({
        app: plannedApp.id,
        service: target.service,
        providerId,
        status: stopped.has(target.service) ? ("exited" as const) : ("running" as const),
        publications: { status: "present", bindings: [] },
      }),
    list: () => Effect.succeed([]),
  };

  const layer = Layer.mergeAll(
    PrivateFileAccessService.layer,
    BunFileSystemLayer.layer,
    testStateStoreLayer,
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(literalLandofile({ name: "test-stop", services: {} }, plannedApp.root)),
      }),
    ),
    makeTestStateStore().layer,
    Layer.succeed(PathsService, options.pathsService ?? makeLandoPaths()),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentPlan) })),
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...TestRouterService,
        removeRoutes: () => Effect.sync(() => void events.push("routes:withdraw")),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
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
        publish: (event) =>
          Effect.sync(() => {
            events.push(event._tag);
            publishedEvents.push(event);
          }),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
  );

  return { layer, currentPlan, events, publishedEvents, destroyCalls, volumes };
};

const expectMissingPath = async (path: string): Promise<void> => {
  try {
    await stat(path);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
    throw cause;
  }
  throw new Error(`Expected ${path} to be removed.`);
};

describe("lando stop", () => {
  test("reports an idle runtime without claiming any services were stopped", async () => {
    const harness = makeStopLayer(plan, { idle: true });
    const result = await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));
    expect(result.servicesStopped).toEqual([]);
    expect(harness.destroyCalls).toEqual([]);
    expect(renderStopAppResult(result)).toBe("stopped: test-stop (runtime idle; nothing was running)");
  });
  test("plans the app, stops provider-lando containers without removing anything, publishes stop events, and renders stopped services", async () => {
    const harness = makeStopLayer();
    const result = await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));

    expect(harness.events).toEqual([
      "pre-init",
      "post-init",
      "pre-app-stop",
      "pre-stop",
      "pre-service-stop",
      "pre-service-stop",
      "post-service-stop",
      "post-service-stop",
      "post-app-stop",
      "post-stop",
      "routes:withdraw",
    ]);
    expect(harness.destroyCalls).toHaveLength(1);
    expect(harness.destroyCalls[0]?.target).toEqual({ app: plan.id, plan: harness.currentPlan });
    expect(harness.destroyCalls[0]?.options).toEqual({ containers: "stop" });
    expect(harness.volumes.has("test_stop_database_data")).toBe(true);
    expect(result.outcome).toBe("stopped");
    expect(result.servicesStopped).toEqual(["database", "web"]);
    expect(result.containers).toEqual([
      { service: ServiceName.make("database"), containerId: "database-container", action: "stopped" },
      { service: ServiceName.make("web"), containerId: "web-container", action: "stopped" },
    ]);
    expect(renderStopAppResult(result)).toBe("stopped: test-stop - database, web");
  });

  test("uses the captured scratch AppRef when stopping a resolved scratch target", async () => {
    await withTempCwd(async (root) => {
      const scratchPlan: AppPlan = {
        ...plan,
        root: AbsolutePath.make(root),
        identity: { appRoot: AbsolutePath.make(root), ownerKey: ownerKey(root) },
      };
      const harness = makeStopLayer(scratchPlan);
      const scratchRef = { kind: "scratch" as const, id: scratchPlan.id, root: scratchPlan.root };

      await Effect.runPromise(
        stopApp({}, { plan: scratchPlan, root: scratchPlan.root, app: scratchRef }).pipe(
          Effect.provide(harness.layer),
        ),
      );

      expect(harness.publishedEvents.find((event) => event._tag === "pre-app-stop")).toMatchObject({
        appRef: scratchRef,
      });
      expect(harness.publishedEvents.find((event) => event._tag === "post-app-stop")).toMatchObject({
        appRef: scratchRef,
      });
    });
  });

  test("cleans host-proxy artifacts under the resolved PathsService roots", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-stop-host-proxy-paths-")));
    const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
    try {
      process.env.LANDO_USER_DATA_ROOT = join(root, "leaked-default-data");
      const pathsService = makeLandoPaths({
        userDataRoot: join(root, "service-data"),
        userCacheRoot: join(root, "service-cache"),
        userConfRoot: join(root, "service-conf"),
        systemPluginRoot: join(root, "service-sys"),
        env: {},
        platform: "linux",
      });
      const hostProxyDir = pathsService.hostProxyRunDir(plan.id, plan.root);
      await mkdir(hostProxyDir, { recursive: true });
      const harness = makeStopLayer(plan, { pathsService });

      await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));

      await expectMissingPath(hostProxyDir);
    } finally {
      if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
      else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a second stop is unchanged and keeps every container", async () => {
    const harness = makeStopLayer();

    await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));
    const second = await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));

    expect(second.outcome).toBe("unchanged");
    expect(second.servicesStopped).toEqual([]);
    expect(second.containers?.map((container) => container.action)).toEqual([
      "already-stopped",
      "already-stopped",
    ]);
    expect(harness.destroyCalls.map((call) => call.options)).toEqual([
      { containers: "stop" },
      { containers: "stop" },
    ]);
    expect(renderStopAppResult(second)).toBe("unchanged: test-stop - already stopped: database, web");
  });

  test("does not auto-stop global services when the app plan declares global requirements", async () => {
    const planWithGlobalRequirement: AppPlan = { ...plan, requires: { globalServices: ["traefik"] } };
    const harness = makeStopLayer(planWithGlobalRequirement);

    await Effect.runPromise(stopApp().pipe(Effect.provide(harness.layer)));

    expect(
      harness.events.some((event) => event.startsWith("pre-global") || event.startsWith("post-global")),
    ).toBe(false);
    expect(harness.destroyCalls).toHaveLength(1);
    expect(String(harness.destroyCalls[0]?.target.app)).toBe("test-stop");
    expect(harness.destroyCalls[0]?.target.plan).toEqual(harness.currentPlan);
  });

  test("preserves the missing Landofile error outside an app directory", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["stop"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("LandofileNotFoundError");
      expect(result.stderr).toContain(`Run \`lando init\` in ${dir} to create an app.`);
    });
  });

  test("renders an explicit unchanged outcome after complete provider evidence", () => {
    expect(renderStopAppResult({ app: "test-stop", outcome: "unchanged", servicesStopped: [] })).toBe(
      "unchanged: test-stop - no services",
    );
  });

  test("skips file-sync cleanup when the engine is unavailable and still stops the app", async () => {
    const callLog: string[] = [];
    const unavailableEngine: FileSyncEngineShape = FileSyncEngine.of({
      id: "mutagen",
      displayName: "Fake Mutagen",
      capabilities: {
        modes: ["two-way-safe"],
        remoteAgentDeployment: "none",
        exclusionPatterns: false,
        conflictReporting: false,
        progressReporting: false,
      },
      isAvailable: Effect.succeed(false),
      setup: () => Effect.void,
      createSession: () => Effect.succeed(FileSyncSessionRef.make("session-fake")),
      flushSession: () => Effect.void,
      pauseSession: () => Effect.void,
      resumeSession: () => Effect.void,
      terminateSession: () =>
        Effect.sync(() => {
          callLog.push("terminate");
        }),
      listSessions: () =>
        Effect.sync(() => {
          callLog.push("listSessions");
          return [];
        }),
      streamEvents: () => Stream.empty,
    });
    const fakeProvider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: "lando",
      displayName: "Lando Runtime Provider",
      version: "0.0.0",
      platform: "linux",
      capabilities,
      isAvailable: Effect.succeed(true),
      setup: () => Effect.void,
      getStatus: Effect.succeed({ state: "running" as const }),
      getVersions: Effect.succeed({ provider: "0.0.0" }),
      buildArtifact: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "buildArtifact",
            message: "unavailable",
            remediation: "Install or start the `lando` provider and confirm it can perform `buildArtifact`.",
          }),
        ),
      pullArtifact: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "pullArtifact",
            message: "unavailable",
            remediation: "Install or start the `lando` provider and confirm it can perform `pullArtifact`.",
          }),
        ),
      removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
      listArtifacts: () => Effect.succeed([]),
      apply: () => Effect.succeed({ changed: false }),
      restart: () => Effect.void,
      waitForExit: () => Effect.succeed({ exitCode: 0 }),
      bringDown: () =>
        Effect.sync(() => {
          callLog.push("provider.destroy");
          return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
      exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      execStream: () => Stream.die("not used"),
      run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      logs: () => Stream.die("not used"),
      inspect: (target) =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId,
          status: "exited" as const,
          publications: { status: "present", bindings: [] },
        }),
      list: () => Effect.succeed([]),
    };
    const layer = Layer.mergeAll(
      testStateStoreLayer,
      PrivateFileAccessService.layer,
      BunFileSystemLayer.layer,
      Layer.succeed(
        LandofileService,
        LandofileService.of({
          discover: Effect.succeed(literalLandofile({ name: "test-stop", services: {} }, plan.root)),
        }),
      ),
      makeTestStateStore().layer,
      Layer.succeed(PathsService, makeLandoPaths()),
      Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          resolveTeardownEvidence: (root) =>
            Effect.succeed(
              root === plan.root ? { kind: "applied" as const, plan } : { kind: "absent" as const },
            ),
          list: Effect.succeed([providerId]),
          capabilities: Effect.succeed(capabilities),
          select: () => Effect.succeed(fakeProvider),
        }),
      ),
      Layer.succeed(
        EventService,
        EventService.of({
          publish: () => Effect.void,
          subscribe: () => Stream.die("not used"),
          subscribeQueue: Effect.die("not used"),
          waitFor: () => Effect.die("not used"),
          subscribeWithHistory: () => Effect.never,
          waitForAny: () => Effect.die("not used"),
          query: () => Effect.succeed([]),
        }),
      ),
      FileSyncResolver.layerWithEngine(unavailableEngine, { platform: ["linux", "darwin", "win32"] }),
    );

    const result = await Effect.runPromise(stopApp().pipe(Effect.provide(layer)));
    expect(result.app).toBe("test-stop");
    expect(callLog).not.toContain("listSessions");
    expect(callLog).toContain("provider.destroy");
  });

  test("surfaces file-sync session listing failure before stopping app writers", async () => {
    const callLog: string[] = [];
    const fakeEngine: FileSyncEngineShape = FileSyncEngine.of({
      id: "mutagen",
      displayName: "Fake Mutagen",
      capabilities: {
        modes: ["two-way-safe"],
        remoteAgentDeployment: "none",
        exclusionPatterns: false,
        conflictReporting: false,
        progressReporting: false,
      },
      isAvailable: Effect.succeed(true),
      setup: () => Effect.void,
      createSession: () => Effect.succeed(FileSyncSessionRef.make("session-fake")),
      flushSession: () => Effect.void,
      pauseSession: () => Effect.void,
      resumeSession: () => Effect.void,
      terminateSession: () =>
        Effect.sync(() => {
          callLog.push("terminate");
        }),
      listSessions: () =>
        Effect.sync(() => {
          callLog.push("listSessions");
        }).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              new FileSyncStopError({
                engineId: "mutagen",
                sessionRef: "session-web-app-mount",
                message: "daemon unavailable",
                remediation:
                  "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
              }),
            ),
          ),
        ),
      streamEvents: () => Stream.empty,
    });
    const harness = makeStopLayer(plan, {
      appliedFileSync: {
        status: "accelerated",
        engineId: "mutagen",
        sessions: [testSessionSpec("app-mount")],
      },
    });
    const layer = Layer.mergeAll(
      harness.layer,
      FileSyncResolver.layerWithEngine(fakeEngine, { platform: ["linux", "darwin", "win32"] }),
    );

    const error = await Effect.runPromise(stopApp().pipe(Effect.provide(layer), Effect.flip));

    expect(error._tag).toBe("FileSyncStopError");
    expect(callLog).toEqual(["listSessions"]);
    expect(harness.destroyCalls).toHaveLength(0);
  });

  test("surfaces file-sync termination failure after stopping app writers", async () => {
    const existingRefs: ReadonlyArray<FileSyncSessionRef> = [
      FileSyncSessionRef.make("session-web-app-mount"),
      FileSyncSessionRef.make("session-web-cache-mount"),
    ];
    const existing: ReadonlyArray<FileSyncSessionInfo> = existingRefs.map((ref, index) => ({
      ref,
      app: { kind: "user", id: plan.id, root: plan.root },
      service: web.name,
      mountKey: index === 0 ? "app-mount" : "cache-mount",
      spec: testSessionSpec(index === 0 ? "app-mount" : "cache-mount"),
      status: "running",
      lastUpdatedAt: DateTime.makeUnsafe("2026-05-29T00:00:00Z"),
    }));
    const callLog: string[] = [];
    const fakeEngine: FileSyncEngineShape = FileSyncEngine.of({
      id: "mutagen",
      displayName: "Fake Mutagen",
      capabilities: {
        modes: ["two-way-safe"],
        remoteAgentDeployment: "none",
        exclusionPatterns: false,
        conflictReporting: false,
        progressReporting: false,
      },
      isAvailable: Effect.succeed(true),
      setup: () => Effect.void,
      createSession: () => Effect.succeed(FileSyncSessionRef.make("session-fake")),
      flushSession: () => Effect.void,
      pauseSession: () => Effect.void,
      resumeSession: () => Effect.void,
      terminateSession: (ref) =>
        Effect.sync(() => {
          callLog.push(`terminate:${String(ref)}`);
          return ref === existingRefs[0];
        }).pipe(
          Effect.flatMap((shouldFail) =>
            shouldFail
              ? Effect.fail(
                  new FileSyncStopError({
                    engineId: "mutagen",
                    sessionRef: String(ref),
                    message: "daemon unavailable",
                    remediation:
                      "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
                  }),
                )
              : Effect.void,
          ),
        ),
      listSessions: () =>
        Effect.sync(() => {
          callLog.push("listSessions");
          return existing;
        }),
      streamEvents: () => Stream.empty,
    });
    const harness = makeStopLayer(plan, {
      appliedFileSync: {
        status: "accelerated",
        engineId: "mutagen",
        sessions: existing.map((session) => session.spec),
      },
    });
    const layer = Layer.mergeAll(
      harness.layer,
      FileSyncResolver.layerWithEngine(fakeEngine, { platform: ["linux", "darwin", "win32"] }),
    );

    const error = await Effect.runPromise(stopApp().pipe(Effect.provide(layer), Effect.flip));

    expect(error._tag).toBe("FileSyncStopError");
    expect(callLog).toEqual(["listSessions", "listSessions", "terminate:session-web-app-mount"]);
    expect(harness.destroyCalls).toHaveLength(1);
  });

  test("terminates active file-sync sessions after provider.destroy even when the current plan has none", async () => {
    const existingRef = "session-web-app-mount" as FileSyncSessionRef;
    const existing: FileSyncSessionInfo = {
      ref: existingRef,
      app: { kind: "user", id: plan.id, root: plan.root },
      service: web.name,
      mountKey: "app-mount",
      spec: testSessionSpec("app-mount"),
      status: "running",
      lastUpdatedAt: DateTime.makeUnsafe("2026-05-29T00:00:00Z"),
    };
    const callLog: string[] = [];
    const fakeEngine: FileSyncEngineShape = FileSyncEngine.of({
      id: "mutagen",
      displayName: "Fake Mutagen",
      capabilities: {
        modes: ["two-way-safe"],
        remoteAgentDeployment: "none",
        exclusionPatterns: false,
        conflictReporting: false,
        progressReporting: false,
      },
      isAvailable: Effect.succeed(true),
      setup: () => Effect.void,
      createSession: () => Effect.succeed(existingRef),
      flushSession: (ref) =>
        Effect.sync(() => {
          callLog.push(`flush:${String(ref)}`);
        }),
      pauseSession: () => Effect.void,
      resumeSession: () => Effect.void,
      terminateSession: (ref) =>
        Effect.sync(() => {
          callLog.push(`terminate:${String(ref)}`);
        }),
      listSessions: () =>
        Effect.sync(() => {
          callLog.push("listSessions");
          return [existing];
        }),
      streamEvents: () => Stream.empty,
    });
    const fakeProvider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: "lando",
      displayName: "Lando Runtime Provider",
      version: "0.0.0",
      platform: "linux",
      capabilities,
      inspectAppliedFileSync: () =>
        Effect.succeed({
          status: "accelerated",
          engineId: "mutagen",
          sessions: [existing.spec],
        }),
      isAvailable: Effect.succeed(true),
      setup: () => Effect.void,
      getStatus: Effect.succeed({ state: "running" as const }),
      getVersions: Effect.succeed({ provider: "0.0.0" }),
      buildArtifact: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "buildArtifact",
            message: "unavailable",
            remediation: "Install or start the `lando` provider and confirm it can perform `buildArtifact`.",
          }),
        ),
      pullArtifact: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "pullArtifact",
            message: "unavailable",
            remediation: "Install or start the `lando` provider and confirm it can perform `pullArtifact`.",
          }),
        ),
      removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
      listArtifacts: () => Effect.succeed([]),
      apply: () => Effect.succeed({ changed: false }),
      restart: () => Effect.void,
      waitForExit: () => Effect.succeed({ exitCode: 0 }),
      bringDown: () =>
        Effect.sync(() => {
          callLog.push("provider.destroy");
          return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
      exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      execStream: () => Stream.die("not used"),
      run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      logs: () => Stream.die("not used"),
      inspect: (target) =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId,
          status: "exited" as const,
          publications: { status: "present", bindings: [] },
        }),
      list: () => Effect.succeed([]),
    };
    const layer = Layer.mergeAll(
      testStateStoreLayer,
      PrivateFileAccessService.layer,
      BunFileSystemLayer.layer,
      Layer.succeed(
        LandofileService,
        LandofileService.of({
          discover: Effect.succeed(literalLandofile({ name: "test-stop", services: {} }, plan.root)),
        }),
      ),
      makeTestStateStore().layer,
      Layer.succeed(PathsService, makeLandoPaths()),
      Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          resolveTeardownEvidence: (root) =>
            Effect.succeed(
              root === plan.root ? { kind: "applied" as const, plan } : { kind: "absent" as const },
            ),
          list: Effect.succeed([providerId]),
          capabilities: Effect.succeed(capabilities),
          select: () => Effect.succeed(fakeProvider),
        }),
      ),
      Layer.succeed(
        EventService,
        EventService.of({
          publish: () => Effect.void,
          subscribe: () => Stream.die("not used"),
          subscribeQueue: Effect.die("not used"),
          waitFor: () => Effect.die("not used"),
          subscribeWithHistory: () => Effect.never,
          waitForAny: () => Effect.die("not used"),
          query: () => Effect.succeed([]),
        }),
      ),
      FileSyncResolver.layerWithEngine(fakeEngine, { platform: ["linux", "darwin", "win32"] }),
    );

    await Effect.runPromise(stopApp().pipe(Effect.provide(layer)));

    const listIndex = callLog.indexOf("listSessions");
    const flushIndex = callLog.indexOf(`flush:${String(existingRef)}`);
    const terminateIndex = callLog.indexOf(`terminate:${String(existingRef)}`);
    const destroyIndex = callLog.indexOf("provider.destroy");
    expect(listIndex).toBeGreaterThanOrEqual(0);
    expect(flushIndex).toBeGreaterThan(listIndex);
    expect(terminateIndex).toBeGreaterThan(flushIndex);
    expect(destroyIndex).toBeGreaterThan(listIndex);
    expect(destroyIndex).toBeLessThan(flushIndex);
    expect(callLog.filter((entry) => entry === "listSessions")).toHaveLength(2);
    expect(callLog.lastIndexOf("listSessions")).toBeGreaterThan(destroyIndex);
    expect(callLog.lastIndexOf("listSessions")).toBeLessThan(flushIndex);
  });
});

import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";
