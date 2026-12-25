import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTooling } from "@lando/core/cli/operations";
import { LandofileValidationError, PluginManifestError } from "@lando/core/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  LandofileShape,
  type NamedLandofile,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/core/schema";
import {
  AppPlanner,
  ConfigService,
  type EventFor,
  EventService,
  type EventServiceShape,
  type LandoEvent,
  LandofileService,
  PluginRegistry,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/core/services";
import {
  deriveAppPlanCacheKey,
  readAppPlanSourceFingerprint,
  writeCachedAppPlan,
} from "@lando/engine/cache/app-plan";
import * as AppCacheService from "@lando/engine/cache/service";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import * as ProviderExecToolingEngine from "@lando/engine/services/tooling-engine";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, DateTime, Effect, Layer, Queue, Schema, Stream } from "effect";
import { approvedScriptFixtureLayer } from "../_support/project-approval.ts";
import * as BunShellRunner from "../_support/shell-runner.ts";
import { currentTestPlan, environmentResolverLayer } from "../_support/value-contracts.ts";
import { configServiceLayer, emptyConfigServiceLayer } from "./agent-env-test-config.ts";

const providerId = ProviderId.make("lando");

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
  resolvedAt: DateTime.makeUnsafe("2026-05-18T00:00:00Z"),
  source: "tooling.scenario.test",
  runtime: 4 as const,
};

const makeService = (name: string): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
  });

const makePlan = (services: ReadonlyArray<ServicePlan>, primaryName?: string): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("scenario"),
    name: "scenario",
    slug: "scenario",
    root: AbsolutePath.make("/tmp/scenario"),
    provider: providerId,
    primaryService: primaryName === undefined ? undefined : ServiceName.make(primaryName),
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    metadata,
  });

interface ExecRecord {
  readonly service: string;
  readonly command: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

const makeProvider = (
  responses: ReadonlyArray<{ exitCode: number; stdout?: string; stderr?: string }>,
): { provider: RuntimeProviderShape; calls: ReadonlyArray<ExecRecord> } => {
  const calls: ExecRecord[] = [];
  let i = 0;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    displayName: "Fake",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    isAvailable: Effect.succeed(true),
    exec: (target, spec) => {
      calls.push({
        service: String(target.service),
        command: spec.command,
        ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
        ...(spec.env === undefined ? {} : { env: spec.env }),
      });
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      return Effect.succeed({
        exitCode: response.exitCode,
        stdout: response.stdout ?? "",
        stderr: response.stderr ?? "",
      });
    },
    execStream: (target, spec) => {
      calls.push({
        service: String(target.service),
        command: spec.command,
        ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
        ...(spec.env === undefined ? {} : { env: spec.env }),
      });
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      const stdout = response.stdout ?? "";
      const stderr = response.stderr ?? "";
      const chunks = [];
      if (stdout.length > 0)
        chunks.push({ kind: "stdout" as const, chunk: new TextEncoder().encode(stdout) });
      if (stderr.length > 0)
        chunks.push({ kind: "stderr" as const, chunk: new TextEncoder().encode(stderr) });
      chunks.push({ exitCode: response.exitCode });
      return Stream.fromIterable(chunks);
    },
  };
  return { provider, calls };
};

const makeLayer = (options: {
  readonly landofile: LandofileShape;
  readonly plan: AppPlan;
  readonly provider: RuntimeProviderShape;
  readonly planError?: LandofileValidationError;
  readonly planCalls?: number[];
  readonly planCwds?: string[];
  readonly configLayer?: Layer.Layer<ConfigService>;
}) => {
  const landofileLayer = Layer.succeed(
    LandofileService,
    LandofileService.of({
      discover: loadAuthoredDocuments(
        [
          {
            file: `${options.plan.root}/.lando.yml`,
            value: Schema.encodeSync(LandofileShape)(options.landofile),
          },
        ],
        { appRoot: options.plan.root, file: `${options.plan.root}/.lando.yml` },
      ),
    }),
  );
  const plannerLayer = Layer.succeed(
    AppPlanner,
    AppPlanner.of({
      plan: () => {
        options.planCalls?.push(1);
        return discoveryCwd().pipe(
          Effect.tap((cwd) => Effect.sync(() => options.planCwds?.push(cwd))),
          Effect.andThen(
            options.planError === undefined
              ? Effect.succeed(currentTestPlan(options.plan))
              : Effect.fail(options.planError),
          ),
        );
      },
    }),
  );
  const registryLayer = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(options.provider),
    }),
  );
  return Layer.mergeAll(
    BunProcessRunner.layer,
    BunShellRunner.layer(() => {
      throw new TypeError("Interactive host tooling is unavailable in tests.");
    }),
    PrivateFileAccessService.layer,
    landofileLayer,
    plannerLayer,
    registryLayer,
    ProviderExecToolingEngine.layer.pipe(Layer.provideMerge(environmentResolverLayer())),
    options.configLayer ?? emptyConfigServiceLayer,
  );
};

const emptyPluginRegistry = Layer.succeed(
  PluginRegistry,
  PluginRegistry.of({
    list: Effect.succeed([]),
    load: () => Effect.die("not used"),
    loadServiceType: () => Effect.die("not used"),
    loadServiceFeature: () => Effect.die("not used"),
    loadAppFeature: () => Effect.die("not used"),
  }),
);

const withTempToolingApp = async <T>(run: (root: string, cacheRoot: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-tooling-plan-cache-app-"));
  const cacheRoot = await mkdtemp(join(tmpdir(), "lando-tooling-plan-cache-root-"));
  const previousCwd = process.cwd();
  try {
    await writeFile(join(root, ".lando.yml"), "name: scenario\n");
    process.chdir(root);
    return await run(root, cacheRoot);
  } finally {
    process.chdir(previousCwd);
    await rm(root, { recursive: true, force: true });
    await rm(cacheRoot, { recursive: true, force: true });
  }
};

const cachedPlanKey = async (
  landofile: NamedLandofile,
  appRoot: string,
  provider: RuntimeProviderShape,
): Promise<string> =>
  deriveAppPlanCacheKey({
    hostProvider: "lando",
    appRoot,
    landofile: { ...landofile, provider: ProviderId.make(provider.id) },
    pluginManifests: [],
    sourceFingerprint: await Effect.runPromise(readAppPlanSourceFingerprint(appRoot)),
  });

const cacheAwareLayer = (options: {
  readonly landofile: LandofileShape;
  readonly plan: AppPlan;
  readonly provider: RuntimeProviderShape;
  readonly planCalls?: number[];
  readonly planCwds?: string[];
}) => Layer.mergeAll(makeLayer(options), emptyPluginRegistry, AppCacheService.layer);

const configLayer = (defaultProviderId: string | null) =>
  configServiceLayer(Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId }));

const recordingEventLayer = (events: LandoEvent[]) =>
  Layer.effect(
    EventService,
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<LandoEvent>();
      const service: EventServiceShape = {
        publish: Effect.fnUntraced(function* (event: LandoEvent) {
          events.push(event);
          yield* Queue.offer(queue, event);
        }),
        subscribe: <Name extends string>(name: Name) =>
          Stream.fromQueue(queue).pipe(
            Stream.filter((event): event is EventFor<Name> => name === "*" || event._tag === name),
          ),
        subscribeQueue: Effect.succeed(queue),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      };
      return service;
    }),
  );

const runtimeFor = <A, E, R>(layer: Layer.Layer<A, E, R>) => Effect.provide(layer);

describe("runTooling — CLI rendering", () => {
  test("publishes task-tree events for successful provider-exec tooling output", async () => {
    // Given
    const events: LandoEvent[] = [];
    const { provider } = makeProvider([
      {
        exitCode: 0,
        stdout:
          "DB=bare-db-password\nDEFAULT=bare-default-token\nTASK=bare-task-password\nREGION=us-east-1\n",
      },
    ]);
    const landofile: LandofileShape = {
      name: "scenario",
      toolingDefaults: { env: { DEFAULT_API_TOKEN: "bare-default-token" } },
      tooling: {
        composer: {
          service: "appserver",
          cmd: "composer install",
          env: { TASK_PASSWORD: "bare-task-password" },
        },
      },
    };
    const service = {
      ...makeService("appserver"),
      environment: { DB_PASSWORD: "bare-db-password", APP_REGION: "us-east-1" },
    };
    const layer = Layer.mergeAll(
      makeLayer({ landofile, plan: makePlan([service]), provider }),
      recordingEventLayer(events),
    );

    // When
    const result = await Effect.runPromise(runTooling({ name: "composer" }).pipe(runtimeFor(layer)));

    // Then: output stays on the result/sink path; the tree carries structure only.
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("bare-db-password");
    expect(result.stdout).toContain("bare-default-token");
    expect(result.stdout).toContain("bare-task-password");
    expect(result.stdout).toContain("us-east-1");
    expect(events.map((event) => event._tag)).toEqual([
      "task.tree.start",
      "task.start",
      "task.complete",
      "task.tree.complete",
    ]);
    expect(events.find((event) => event._tag === "task.tree.start")).toMatchObject({
      parentId: "tooling:composer",
      label: "composer",
      children: [{ id: "tooling:composer:exec", label: "executing" }],
    });
    expect(events.filter((event) => event._tag === "task.detail")).toEqual([]);
    expect(events.find((event) => event._tag === "task.complete")).toMatchObject({
      taskId: "tooling:composer:exec",
    });
    expect(events.find((event) => event._tag === "task.tree.complete")).toMatchObject({
      parentId: "tooling:composer",
      succeeded: 1,
      failed: 0,
    });
  });

  test("publishes task.fail for non-zero provider-exec tooling without body detail events", async () => {
    const events: LandoEvent[] = [];
    const { provider } = makeProvider([{ exitCode: 7, stdout: "before\n", stderr: "boom\n" }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: { composer: { service: "appserver", cmd: "composer install" } },
    };
    const layer = Layer.mergeAll(
      makeLayer({ landofile, plan: makePlan([makeService("appserver")], "appserver"), provider }),
      recordingEventLayer(events),
    );

    const result = await Effect.runPromise(runTooling({ name: "composer" }).pipe(runtimeFor(layer)));

    expect(result.exitCode).toBe(7);
    expect(result.stderr).toContain("boom");
    expect(events.filter((event) => event._tag === "task.detail")).toEqual([]);
    expect(events.find((event) => event._tag === "task.fail")).toMatchObject({
      taskId: "tooling:composer:exec",
      exitCode: 7,
    });
    expect(events.find((event) => event._tag === "task.tree.complete")).toMatchObject({
      parentId: "tooling:composer",
      succeeded: 0,
      failed: 1,
    });
  });

  test("resolves the app plan through AppPlanner (not a separate tooling cache key)", async () => {
    await withTempToolingApp(async (root, cacheRoot) => {
      const plan = { ...makePlan([makeService("appserver")], "appserver"), root: AbsolutePath.make(root) };
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "from-planner\n" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { composer: { service: "appserver", cmd: "composer" } },
      };
      const planCalls: number[] = [];
      const layer = cacheAwareLayer({ landofile, plan, provider, planCalls });

      const result = await Effect.runPromise(
        runTooling({ name: "composer", cacheRoot }).pipe(runtimeFor(layer)),
      );

      expect(result.stdout).toBe("from-planner\n");
      expect(planCalls).toHaveLength(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.service).toBe("appserver");
    });
  });

  test("plans through AppPlanner when bundled plugins are present", async () => {
    await withTempToolingApp(async (root, cacheRoot) => {
      const plan = { ...makePlan([makeService("appserver")], "appserver"), root: AbsolutePath.make(root) };
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "bundled-planner\n" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { composer: { service: "appserver", cmd: "composer" } },
      };
      const planCalls: number[] = [];
      const layer = Layer.mergeAll(
        makeLayer({ landofile, plan, provider, planCalls }),
        PluginRegistryLayer.layer,
        AppCacheService.layer,
      );

      const result = await Effect.runPromise(
        runTooling({ name: "composer", cacheRoot }).pipe(runtimeFor(layer)),
      );

      expect(result.stdout).toBe("bundled-planner\n");
      expect(planCalls).toHaveLength(1);
      expect(calls[0]?.service).toBe("appserver");
    });
  });

  test("plans from the app root when tooling runs from a subdirectory", async () => {
    await withTempToolingApp(async (root, cacheRoot) => {
      const planned = { ...makePlan([makeService("appserver")], "appserver"), root: AbsolutePath.make(root) };
      const { provider } = makeProvider([{ exitCode: 0, stdout: "planned\n" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { composer: { service: "appserver", cmd: "composer" } },
      };
      const planCalls: number[] = [];
      const planCwds: string[] = [];
      const subdir = join(root, "subdir");
      await mkdir(subdir);
      process.chdir(subdir);
      const layer = cacheAwareLayer({ landofile, plan: planned, provider, planCalls, planCwds });

      const result = await Effect.runPromise(
        runTooling({ name: "composer", cacheRoot }).pipe(runtimeFor(layer)),
      );

      expect(result.stdout).toBe("planned\n");
      expect(planCalls).toHaveLength(1);
      expect(planCwds).toEqual([root]);
    });
  });

  test("bypasses the app-plan cache when plugin manifests cannot be enumerated", async () => {
    await withTempToolingApp(async (root, cacheRoot) => {
      const cachedPlan = { ...makePlan([makeService("cached")], "cached"), root: AbsolutePath.make(root) };
      const freshPlan = {
        ...makePlan([makeService("appserver")], "appserver"),
        root: AbsolutePath.make(root),
      };
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "fresh\n" }]);
      const landofile: NamedLandofile = {
        name: "scenario",
        tooling: { composer: { service: "appserver", cmd: "composer" } },
      };
      await Effect.runPromise(
        writeCachedAppPlan({
          cacheRoot,
          appName: "scenario",
          appRoot: root,
          key: await cachedPlanKey(landofile, root, provider),
          plan: currentTestPlan(cachedPlan),
          now: () => 1,
        }).pipe(Effect.provide(AppCacheService.layer)),
      );
      const planCalls: number[] = [];
      const layer = Layer.mergeAll(
        makeLayer({ landofile, plan: freshPlan, provider, planCalls }),
        Layer.succeed(
          PluginRegistry,
          PluginRegistry.of({
            list: Effect.fail(
              new PluginManifestError({
                message: "plugin registry unavailable",
                issues: [{ path: [], message: "not used" }],
                remediation: "Correct the plugin manifest.",
              }),
            ),
            load: () => Effect.die("not used"),
            loadServiceType: () => Effect.die("not used"),
            loadServiceFeature: () => Effect.die("not used"),
            loadAppFeature: () => Effect.die("not used"),
          }),
        ),
        AppCacheService.layer,
      );

      const result = await Effect.runPromise(
        runTooling({ name: "composer", cacheRoot }).pipe(runtimeFor(layer)),
      );

      expect(result.stdout).toBe("fresh\n");
      expect(planCalls).toHaveLength(1);
      expect(calls[0]?.service).toBe("appserver");
    });
  });

  test("execs tooling against the plan returned by AppPlanner", async () => {
    await withTempToolingApp(async (root, cacheRoot) => {
      const configuredProviderId = ProviderId.make("docker");
      const planned = {
        ...makePlan([makeService("appserver")], "appserver"),
        root: AbsolutePath.make(root),
        provider: configuredProviderId,
      };
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "configured-plan\n" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { composer: { service: "appserver", cmd: "composer" } },
      };
      const layer = Layer.mergeAll(
        makeLayer({ landofile, plan: planned, provider }),
        configLayer("docker"),
        AppCacheService.layer,
      );

      const result = await Effect.runPromise(
        runTooling({ name: "composer", cacheRoot }).pipe(runtimeFor(layer)),
      );

      expect(result.stdout).toBe("configured-plan\n");
      expect(calls[0]?.service).toBe("appserver");
    });
  });

  test("does not read legacy tooling-only app-plan cache keys", async () => {
    await withTempToolingApp(async (root, cacheRoot) => {
      const stalePlan = {
        ...makePlan([makeService("stale")], "stale"),
        root: AbsolutePath.make(root),
        provider: ProviderId.make("docker"),
      };
      const freshPlan = { ...makePlan([makeService("fresh")], "fresh"), root: AbsolutePath.make(root) };
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "fresh\n" }]);
      const staleLandofile: NamedLandofile = {
        name: "scenario",
        services: { [ServiceName.make("web")]: { type: "node", environment: { NODE_ENV: "stale" } } },
        tooling: { test: { cmd: "bun test" } },
      };
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { test: { cmd: "bun test" } },
      };
      const staleKey = await cachedPlanKey(staleLandofile, root, provider);
      await Effect.runPromise(
        writeCachedAppPlan({
          cacheRoot,
          appName: "scenario",
          appRoot: root,
          key: staleKey,
          plan: currentTestPlan(stalePlan),
          now: () => 1,
        }).pipe(Effect.provide(AppCacheService.layer)),
      );
      const planCalls: number[] = [];
      const layer = cacheAwareLayer({ landofile, plan: freshPlan, provider, planCalls });

      const result = await Effect.runPromise(runTooling({ name: "test", cacheRoot }).pipe(runtimeFor(layer)));

      expect(result.stdout).toBe("fresh\n");
      expect(planCalls).toHaveLength(1);
      expect(calls[0]?.service).toBe("fresh");
    });
  });

  test("returns the verbatim exit code, stdout, and stderr from RuntimeProvider.exec", async () => {
    const plan = makePlan(
      [{ ...makeService("appserver"), environment: { PLAN_SECRET: "plan-secret" } }],
      "appserver",
    );
    const { provider, calls } = makeProvider([
      { exitCode: 5, stdout: "out-1\nbare-task-password\n", stderr: "bare-default-token\n" },
    ]);
    const landofile: LandofileShape = {
      name: "scenario",
      toolingDefaults: {
        env:
          Schema.decodeUnknownSync(LandofileShape)({
            toolingDefaults: { env: { DEFAULT_API_TOKEN: "bare-default-token", NUMERIC_SECRET: 12_345_678 } },
          }).toolingDefaults?.env ?? {},
      },
      tooling: {
        composer: {
          service: "appserver",
          cmd: "composer",
          env:
            Schema.decodeUnknownSync(LandofileShape)({
              tooling: { task: { env: { TASK_PASSWORD: "bare-task-password", BOOLEAN_SECRET: true } } },
            }).tooling?.task?.env ?? {},
        },
      },
    };
    const layer = makeLayer({ landofile, plan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "composer", input: { _tag: "RawArgv", argv: ["install"] } }).pipe(runtimeFor(layer)),
    );

    expect(result.tool).toBe("composer");
    expect(result.service).toBe("appserver");
    expect(result.exitCode).toBe(5);
    expect(result.stdout).toBe("out-1\nbare-task-password\n");
    expect(result.stderr).toBe("bare-default-token\n");
    expect(result.redactionTokens).toEqual([
      "plan-secret",
      "bare-default-token",
      "12345678",
      "bare-task-password",
      "true",
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("appserver");
    expect(calls[0]?.command).toEqual(["sh", "-c", 'composer "$@"', "lando-tooling", "install"]);
  });

  test("passes folded tooling defaults through the provider engine", async () => {
    // Given
    const plan = makePlan([makeService("default-service"), makeService("worker")], "default-service");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const authoredLandofile: LandofileShape = {
      name: "scenario",
      toolingDefaults: {
        service: "default-service",
        dir: PortablePath.make("/workspace/from-defaults"),
        env: { DEFAULT_ONLY: "default", SHARED: "default" },
      },
      tooling: { inspect: { cmd: "env" } },
    };
    const landofile = await Effect.runPromise(
      loadAuthoredDocuments(
        [{ file: "/tmp/scenario/.lando.yml", value: Schema.encodeSync(LandofileShape)(authoredLandofile) }],
        { appRoot: "/tmp/scenario", file: "/tmp/scenario/.lando.yml" },
      ).pipe(Effect.map((compiled) => compiled.document)),
    );
    const layer = makeLayer({ landofile, plan, provider });

    // When
    await Effect.runPromise(runTooling({ name: "inspect" }).pipe(runtimeFor(layer)));

    // Then
    expect(calls[0]).toMatchObject({
      service: "default-service",
      cwd: "/workspace/from-defaults",
      env: { DEFAULT_ONLY: "default", SHARED: "default" },
    });
  });

  test("passes folded task overrides through the provider engine", async () => {
    // Given
    const plan = makePlan([makeService("default-service"), makeService("worker")], "default-service");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const authoredLandofile: LandofileShape = {
      name: "scenario",
      toolingDefaults: {
        service: "default-service",
        dir: PortablePath.make("/workspace/from-defaults"),
        env: { DEFAULT_ONLY: "default", SHARED: "default" },
      },
      tooling: {
        inspect: {
          service: "worker",
          cmd: "env",
          dir: PortablePath.make("/workspace/from-task"),
          env: { SHARED: "task", TASK_ONLY: "task" },
        },
      },
    };
    const landofile = await Effect.runPromise(
      loadAuthoredDocuments(
        [{ file: "/tmp/scenario/.lando.yml", value: Schema.encodeSync(LandofileShape)(authoredLandofile) }],
        { appRoot: "/tmp/scenario", file: "/tmp/scenario/.lando.yml" },
      ).pipe(Effect.map((compiled) => compiled.document)),
    );
    const layer = makeLayer({ landofile, plan, provider });

    // When
    await Effect.runPromise(runTooling({ name: "inspect" }).pipe(runtimeFor(layer)));

    // Then
    expect(calls[0]).toMatchObject({
      service: "worker",
      cwd: "/workspace/from-task",
      env: { DEFAULT_ONLY: "default", SHARED: "task", TASK_ONLY: "task" },
    });
  });

  test("appends pass-through args to argv-form cmd", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: {
        phpunit: {
          service: "appserver",
          cmd: ["phpunit", "--colors=always"],
        },
      },
    };
    const layer = makeLayer({ landofile, plan, provider });

    await Effect.runPromise(
      runTooling({ name: "phpunit", input: { _tag: "RawArgv", argv: ["--testdox"] } }).pipe(
        runtimeFor(layer),
      ),
    );

    expect(calls[0]?.command).toEqual(["phpunit", "--colors=always", "--testdox"]);
  });

  test("runs each entry in cmds: sequentially under sh -c, appending args to the last entry only", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([
      { exitCode: 0, stdout: "install-out\n" },
      { exitCode: 0, stdout: "test-out\n" },
    ]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: {
        test: {
          service: "appserver",
          cmds: ["composer install", "phpunit"],
        },
      },
    };
    const layer = makeLayer({ landofile, plan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "test", input: { _tag: "RawArgv", argv: ["--testdox"] } }).pipe(runtimeFor(layer)),
    );

    expect(calls.map((call) => call.command)).toEqual([
      ["sh", "-c", 'composer install "$@"', "lando-tooling"],
      ["sh", "-c", 'phpunit "$@"', "lando-tooling", "--testdox"],
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("install-out\ntest-out\n");
  });

  test("fails fast with ToolingCompileError on unknown tooling command", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: { composer: { service: "appserver", cmd: "composer" } },
    };
    const layer = makeLayer({ landofile, plan, provider });

    const exit = await Effect.runPromiseExit(runTooling({ name: "missing" }).pipe(runtimeFor(layer)));

    expect(exit._tag).toBe("Failure");
    expect(calls).toHaveLength(0);
    if (exit._tag !== "Failure") return;
    const flat = JSON.stringify(exit.cause);
    expect(flat).toContain("ToolingCompileError");
    expect(flat).toContain("missing");
  });

  test("fails with ToolingExecError when the task has neither cmd nor cmds", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: { empty: { service: "appserver" } },
    };
    const layer = makeLayer({ landofile, plan, provider });

    const exit = await Effect.runPromiseExit(runTooling({ name: "empty" }).pipe(runtimeFor(layer)));

    expect(exit._tag).toBe("Failure");
    expect(calls).toHaveLength(0);
  });

  test("does NOT write stderr to process.stderr directly — result.stderr is returned for the CLI boundary to render", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider } = makeProvider([{ exitCode: 1, stdout: "", stderr: "boom\n" }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: { composer: { service: "appserver", cmd: "composer" } },
    };
    const layer = makeLayer({ landofile, plan, provider });

    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr) as typeof process.stderr.write;
    (process.stderr as unknown as { write: typeof process.stderr.write }).write = ((
      chunk: string | Uint8Array,
    ) => {
      writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const result = await Effect.runPromise(runTooling({ name: "composer" }).pipe(runtimeFor(layer)));
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("boom\n");
      expect(writes).toHaveLength(0);
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
    }
  });

  test("resolves to the primary service when the task does not declare service:", async () => {
    const plan = makePlan([makeService("web"), makeService("database")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: { test: { cmd: "bun test" } },
    };
    const layer = makeLayer({ landofile, plan, provider });

    await Effect.runPromise(runTooling({ name: "test" }).pipe(runtimeFor(layer)));

    expect(calls[0]?.service).toBe("web");
  });

  test("fails with ToolingExecError when the task does not declare service: and the app has no primary", async () => {
    const plan = makePlan([makeService("database"), makeService("cache")]);
    const { provider } = makeProvider([{ exitCode: 0 }]);
    const landofile: LandofileShape = {
      name: "scenario",
      tooling: { test: { cmd: "bun test" } },
    };
    const layer = makeLayer({ landofile, plan, provider });

    const exit = await Effect.runPromiseExit(runTooling({ name: "test" }).pipe(runtimeFor(layer)));

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(JSON.stringify(exit.cause)).toContain("ToolingExecError");
  });
});

const withAppRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-tooling-scenario-bun-sh-"));
  const previousCwd = process.cwd();
  try {
    await writeFile(join(root, ".lando.yml"), "name: scenario\n");
    process.chdir(root);
    return await run(root);
  } finally {
    process.chdir(previousCwd);
    await rm(root, { recursive: true, force: true });
  }
};

const writeBunShScript = async (appRoot: string, relativePath: string, contents: string): Promise<string> => {
  const target = join(appRoot, ".lando", "scripts", relativePath);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, contents);
  return target;
};

describe("runTooling — .bun.sh script-backed tasks", () => {
  test("runs a .lando/scripts/<name>.bun.sh task through the host engine and returns its output", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "greet.bun.sh",
        ["# ---", "# desc: Print a greeting", "# ---", "echo -n 'hi-from-bun-sh'", ""].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const planCalls: number[] = [];
      const layer = makeLayer({ landofile, plan, provider, planCalls });

      const result = await Effect.runPromise(
        runTooling({ name: "greet" }).pipe(
          Effect.provide(approvedScriptFixtureLayer(root)),
          runtimeFor(layer),
        ),
      );

      expect(result.tool).toBe("app:greet");
      expect(result.service).toBe(":host");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("hi-from-bun-sh");
      expect(calls).toHaveLength(0);
      expect(planCalls).toHaveLength(0);
    });
  });

  test("a script task runs without loading global config or resolving unrelated expressions", async () => {
    await withAppRoot(async (root) => {
      // Given a zero-service Landofile whose only authored task carries an
      // unresolvable deferred expression, plus a global config that cannot load
      await writeBunShScript(
        root,
        "greet.bun.sh",
        ["# ---", "# desc: Print a greeting", "# ---", "echo -n 'hi-from-bun-sh'", ""].join("\n"),
      );
      const plan = makePlan([]);
      const { provider, calls } = makeProvider([]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { other: { service: ":host", cmd: "echo {{ app.nope }}" } },
      };
      const planCalls: number[] = [];
      const brokenConfig = Layer.succeed(
        ConfigService,
        ConfigService.of({
          load: Effect.die("Unexpected config read on script shortcut"),
          get: () => Effect.die("Unexpected config read on script shortcut"),
        }),
      );
      const layer = makeLayer({ landofile, plan, provider, planCalls, configLayer: brokenConfig });

      // When the script-backed task is invoked
      const result = await Effect.runPromise(
        runTooling({ name: "greet" }).pipe(
          Effect.provide(approvedScriptFixtureLayer(root)),
          runtimeFor(layer),
        ),
      );

      // Then the shortcut path still runs the script untouched
      expect(result.stdout).toBe("hi-from-bun-sh");
      expect(result.exitCode).toBe(0);
      expect(calls).toHaveLength(0);
      expect(planCalls).toHaveLength(0);
    });
  });

  test("service-contributed tooling outranks a same-name script after planning", async () => {
    await withAppRoot(async (root) => {
      // Given
      await writeBunShScript(
        root,
        "build.bun.sh",
        ["# ---", "# desc: Script build", "# ---", "echo from-script", ""].join("\n"),
      );
      const service = makeService("appserver");
      const plan = attachEffectiveTooling(makePlan([service]), {
        build: { service: "appserver", cmd: "from-service" },
      });
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "from-service\n" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        services: { [ServiceName.make("appserver")]: { type: "node" } },
      };
      const planCalls: number[] = [];
      const layer = makeLayer({ landofile, plan, provider, planCalls });

      // When
      const result = await Effect.runPromise(runTooling({ name: "build" }).pipe(runtimeFor(layer)));

      // Then
      expect(result.stdout).toBe("from-service\n");
      expect(calls[0]?.command).toEqual(["sh", "-c", 'from-service "$@"', "lando-tooling"]);
      expect(planCalls).toHaveLength(1);
    });
  });

  test("runs a matching script when service app planning fails", async () => {
    await withAppRoot(async (root) => {
      // Given
      await writeBunShScript(
        root,
        "recover.bun.sh",
        ["# ---", "# desc: Recovery script", "# ---", "echo -n recovered", ""].join("\n"),
      );
      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([]);
      const landofile: LandofileShape = {
        name: "scenario",
        services: { [ServiceName.make("appserver")]: { type: "node" } },
      };
      const planError = new LandofileValidationError({
        message: "planned failure",
        remediation: "Fix the service configuration.",
        file: join(root, ".lando.yml"),
        issues: [{ path: [], message: "service planning failed" }],
      });
      const planCalls: number[] = [];
      const layer = makeLayer({ landofile, plan, provider, planError, planCalls });

      // When
      const result = await Effect.runPromise(
        runTooling({ name: "recover" }).pipe(
          Effect.provide(approvedScriptFixtureLayer(root)),
          runtimeFor(layer),
        ),
      );

      // Then
      expect(result.stdout).toBe("recovered");
      expect(calls).toHaveLength(0);
      expect(planCalls).toHaveLength(1);
    });
  });

  test("preserves the planning failure when no matching script exists", async () => {
    await withAppRoot(async (root) => {
      // Given
      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider } = makeProvider([]);
      const landofile: LandofileShape = {
        name: "scenario",
        services: { [ServiceName.make("appserver")]: { type: "node" } },
      };
      const planError = new LandofileValidationError({
        message: "original planning failure",
        remediation: "Fix the service configuration.",
        file: join(root, ".lando.yml"),
        issues: [{ path: [], message: "service planning failed" }],
      });
      const layer = makeLayer({ landofile, plan, provider, planError });

      // When
      const exit = await Effect.runPromiseExit(runTooling({ name: "missing" }).pipe(runtimeFor(layer)));

      // Then
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.squash(exit.cause)).toBe(planError);
      }
    });
  });

  test("publishes task-tree events for successful .bun.sh host tooling output", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "greet.bun.sh",
        ["# ---", "# desc: Print a greeting", "# ---", "echo 'hi-from-bun-sh'", ""].join("\n"),
      );

      const events: LandoEvent[] = [];
      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const layer = Layer.mergeAll(makeLayer({ landofile, plan, provider }), recordingEventLayer(events));

      const result = await Effect.runPromise(
        runTooling({ name: "greet" }).pipe(
          Effect.provide(approvedScriptFixtureLayer(root)),
          runtimeFor(layer),
        ),
      );

      expect(result.service).toBe(":host");
      expect(result.stdout).toContain("hi-from-bun-sh");
      expect(events.map((event) => event._tag)).toEqual([
        "task.tree.start",
        "task.start",
        "task.complete",
        "task.tree.complete",
      ]);
      expect(events.filter((event) => event._tag === "task.detail")).toEqual([]);
    });
  });

  test("matches nested script paths to colon-separated canonical ids", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        join("db", "wait.bun.sh"),
        ["# ---", "# desc: Wait for the DB", "# ---", "echo -n 'db-ok'", ""].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const layer = makeLayer({ landofile, plan, provider });

      const result = await Effect.runPromise(
        runTooling({ name: "db:wait" }).pipe(
          Effect.provide(approvedScriptFixtureLayer(root)),
          runtimeFor(layer),
        ),
      );

      expect(result.tool).toBe("app:db:wait");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("db-ok");
      expect(calls).toHaveLength(0);
    });
  });

  test("returns a failing .bun.sh task's exit code and output as a tooling result", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "fail.bun.sh",
        [
          "# ---",
          "# desc: Fail on purpose",
          "# ---",
          "echo first; echo second; echo diagnostic 1>&2; exit 7",
          "",
        ].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const layer = makeLayer({ landofile, plan, provider });

      const result = await Effect.runPromise(
        runTooling({ name: "fail" }).pipe(
          Effect.provide(approvedScriptFixtureLayer(root)),
          runtimeFor(layer),
        ),
      );
      expect(result).toMatchObject({
        service: ":host",
        exitCode: 7,
        stdout: "first\nsecond\n",
        stderr: "diagnostic\n",
      });
    });
  });

  test("Landofile tooling.<id> overrides an auto-discovered script and routes through providerExec", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "build.bun.sh",
        [
          "# ---",
          "# desc: Script-backed build (should be overridden)",
          "# ---",
          "process.stdout.write('from-script');",
          "",
        ].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "from-provider" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { build: { service: "appserver", cmd: "make" } },
      };
      const layer = makeLayer({ landofile, plan, provider });

      const result = await Effect.runPromise(runTooling({ name: "build" }).pipe(runtimeFor(layer)));

      expect(result.service).toBe("appserver");
      expect(result.stdout).toBe("from-provider");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.command).toEqual(["sh", "-c", 'make "$@"', "lando-tooling"]);
    });
  });

  test("Landofile tooling.<id> wins over a script even when the user invokes with the canonical app:<id> form", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "build.bun.sh",
        [
          "# ---",
          "# desc: Script-backed build (must NOT run for app:build)",
          "# ---",
          "echo from-script",
          "",
        ].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "from-provider" }]);
      const landofile: LandofileShape = {
        name: "scenario",
        tooling: { build: { service: "appserver", cmd: "make" } },
      };
      const layer = makeLayer({ landofile, plan, provider });

      const result = await Effect.runPromise(runTooling({ name: "app:build" }).pipe(runtimeFor(layer)));

      expect(result.service).toBe("appserver");
      expect(result.stdout).toBe("from-provider");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.command).toEqual(["sh", "-c", 'make "$@"', "lando-tooling"]);
    });
  });

  test("rejects a .bun.sh that declares a non-:host service with NotImplementedError", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "in-service.bun.sh",
        [
          "# ---",
          "# desc: Targets a container service",
          "# service: appserver",
          "# ---",
          "console.log('nope');",
          "",
        ].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const layer = makeLayer({ landofile, plan, provider });

      const exit = await Effect.runPromiseExit(runTooling({ name: "in-service" }).pipe(runtimeFor(layer)));
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      const flat = JSON.stringify(exit.cause);
      expect(flat).toContain("NotImplementedError");
      expect(flat).toContain("are not supported");
      expect(flat).not.toContain("Alpha");
      expect(flat).not.toContain("Beta");
      expect(flat).toContain("Remove the service field");
      expect(calls).toHaveLength(0);
    });
  });

  test("surfaces a malformed .bun.sh script as BunShellScriptFrontMatterError at invocation time", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(root, "broken.bun.sh", ["console.log('no front matter');", ""].join("\n"));

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const layer = makeLayer({ landofile, plan, provider });

      const exit = await Effect.runPromiseExit(runTooling({ name: "broken" }).pipe(runtimeFor(layer)));
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      expect(JSON.stringify(exit.cause)).toContain("BunShellScriptFrontMatterError");
    });
  });

  test("falls through to ToolingCompileError when neither Landofile nor .bun.sh defines the task", async () => {
    await withAppRoot(async (root) => {
      await writeBunShScript(
        root,
        "build.bun.sh",
        ["# ---", "# desc: Real task", "# ---", "console.log('build');", ""].join("\n"),
      );

      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([]);
      const landofile: LandofileShape = { name: "scenario" };
      const layer = makeLayer({ landofile, plan, provider });

      const exit = await Effect.runPromiseExit(
        runTooling({ name: "does-not-exist" }).pipe(runtimeFor(layer)),
      );
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      expect(JSON.stringify(exit.cause)).toContain("ToolingCompileError");
      expect(calls).toHaveLength(0);
    });
  });
});
