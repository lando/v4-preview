import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  AppPlanner,
  CacheService,
  CommandRegistry,
  ConfigService,
  DeprecationService,
  EventService,
  FileSyncEngine,
  FileSystem,
  GlobalAppService,
  LandofileService,
  Logger,
  PluginRegistry,
  PluginTrustStore,
  PrivilegeService,
  ProcessRunner,
  Renderer,
  RuntimeProviderRegistry,
  ScratchAppService,
  SecretStore,
  Telemetry,
  ToolingEngine,
} from "@lando/core/services";
import {
  TestClock,
  TestRuntimeProvider,
  makeTestRuntime,
  provideTestRuntime,
  recordedEvents,
} from "@lando/core/testing";
import { ScratchRegistry } from "@lando/engine/scratch-app/registry";
import { ScratchResourceScanner } from "@lando/engine/scratch-app/scanner";
import { CurrentExecutableAppPlan, ServiceName } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { planWithCapabilities, runProviderContract, runProviderContractMatrix } from "@lando/sdk/test";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Fiber, Layer, Queue, Schema } from "effect";

const CacheValue = Schema.Struct({
  name: Schema.String,
  count: Schema.Number,
});

type LayerOutput<LayerValue> =
  LayerValue extends Layer.Layer<infer Output, infer _Error, infer _Input> ? Output : never;

type TypeEquals<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <Value>() => Value extends Left ? 1 : 2
      ? true
      : false
    : false;

type AssertType<Value extends true> = Value;

type ScratchOrAppBootstrap = "scratch" | "app";
const makeScratchOrAppRuntime = (bootstrap: ScratchOrAppBootstrap) => makeTestRuntime({ bootstrap });
type ScratchOrAppRuntime = ReturnType<typeof makeScratchOrAppRuntime>;
type ExpectedScratchOrAppServices =
  | import("@lando/sdk/services").EnvironmentValueResolver
  | import("@lando/sdk/services").ContainerHelperAssets
  | Logger
  | Renderer
  | Telemetry
  | ConfigService
  | EventService
  | DeprecationService
  | PluginTrustStore
  | CacheService
  | FileSystem
  | PrivilegeService
  | SecretStore
  | ProcessRunner
  | PrivateFileAccessService
  | PluginRegistry
  | RuntimeProviderRegistry
  | RuntimeProvider
  | GlobalAppService
  | AppPlanner
  | LandofileService
  | ScratchAppService
  | ScratchRegistry
  | ScratchResourceScanner
  | CommandRegistry
  | ToolingEngine
  | FileSyncEngine;

const distributiveBootstrapReturnCheck: AssertType<
  TypeEquals<LayerOutput<ScratchOrAppRuntime["layer"]>, ExpectedScratchOrAppServices>
> = true;

describe("@lando/core/testing", () => {
  test("bootstrap union return types remain distributive", () => {
    expect(distributiveBootstrapReturnCheck).toBe(true);
  });

  test("makeTestRuntime provides in-memory service doubles and records calls", async () => {
    const runtime = makeTestRuntime({ files: { "/app/.lando.yml": "name: app" } });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const logger = yield* Logger;
        const fileSystem = yield* FileSystem;
        const processRunner = yield* ProcessRunner;
        const config = yield* ConfigService;

        yield* logger.info("boot", { bootstrap: "minimal" });
        const content = yield* fileSystem.readFile("/app/.lando.yml");
        yield* fileSystem.writeAtomic("/tmp/generated", "ok");
        const processResult = yield* processRunner.run({ cmd: "lando", args: ["version"], cwd: "/app" });
        const globalConfig = yield* config.load;

        return { content, processResult, globalConfig };
      }).pipe(Effect.provide(runtime.layer)),
    );

    expect(result.content).toBe("name: app");
    expect(result.processResult).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(result.globalConfig.telemetry).toEqual({ enabled: false });
    expect(runtime.calls.logger).toEqual([
      { level: "info", message: "boot", data: { bootstrap: "minimal" } },
    ]);
    expect(runtime.calls.fileSystem).toEqual([
      { operation: "readFile", path: "/app/.lando.yml" },
      { operation: "writeAtomic", path: "/tmp/generated", content: "ok" },
    ]);
    expect(runtime.calls.processRunner).toEqual([{ cmd: "lando", args: ["version"], cwd: "/app" }]);
    expect(runtime.calls.config).toEqual(["load"]);
    expect(runtime.files.get("/tmp/generated")).toBe("ok");
  });

  test("provideTestRuntime returns a Layer with default config", async () => {
    const config = await Effect.runPromise(
      Effect.flatMap(ConfigService, (service) => service.load).pipe(
        Effect.provide(provideTestRuntime({ bootstrap: "minimal" })),
      ),
    );

    expect(config.telemetry).toEqual({ enabled: false });
  });

  test("EventService double publishes events to queues and waiters", async () => {
    const runtime = makeTestRuntime({ bootstrap: "minimal" });
    const firstEvent = { _tag: "test-runtime:event", value: 1 };
    const secondEvent = { _tag: "test-runtime:event", value: 2 };

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventService;
          const queue = yield* events.subscribeQueue;
          const waiter = yield* events
            .waitFor("test-runtime:event", { filter: (event) => event.value === 2 })
            .pipe(Effect.forkChild);

          yield* Effect.sleep("10 millis");
          yield* events.publish(firstEvent);
          const queued = yield* Queue.take(queue);
          yield* events.publish(secondEvent);
          const waited = yield* Fiber.join(waiter);

          return { queued, waited };
        }),
      ).pipe(Effect.provide(runtime.layer)),
    );

    expect(result).toEqual({ queued: firstEvent, waited: secondEvent });
    expect(runtime.calls.events).toEqual([firstEvent, secondEvent]);
  });

  test("recordedEvents returns redacted test runtime history", async () => {
    const runtime = makeTestRuntime({ bootstrap: "minimal" });
    const secret = "pa55word-secret-value";
    const event = {
      _tag: "test-runtime:secret",
      url: `https://user:${secret}@example.com/asset`,
      token: secret,
    };

    const history = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        yield* events.publish(event);
        return yield* recordedEvents();
      }).pipe(Effect.provide(runtime.layer)),
    );

    expect(JSON.stringify(history)).not.toContain(secret);
    expect(JSON.stringify(history)).toContain("[redacted]");
    expect(runtime.calls.events).toEqual([event]);
  });

  test("CacheService double stores values in memory and reports misses", async () => {
    const runtime = makeTestRuntime({ bootstrap: "minimal" });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* CacheService;

        yield* cache.write("cache:value", { name: "app", count: 1 });
        const hit = yield* cache.read("cache:value", CacheValue);
        const miss = yield* cache.read("cache:missing", CacheValue);
        yield* cache.writeAtomic("/cache/blob", "payload");

        return { hit, miss, atomic: runtime.files.get("/cache/blob") };
      }).pipe(Effect.provide(runtime.layer)),
    );

    expect(result).toEqual({ hit: { name: "app", count: 1 }, miss: null, atomic: "payload" });
  });

  test("CacheService double honors immediate expiry and keeps no-ttl entries", async () => {
    const runtime = makeTestRuntime({ bootstrap: "minimal" });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* CacheService;

        yield* cache.write("cache:expired", { name: "expired", count: 1 }, 0);
        const expired = yield* cache.read("cache:expired", CacheValue);
        yield* cache.write("cache:persistent", { name: "persistent", count: 2 });
        const persistent = yield* cache.read("cache:persistent", CacheValue);
        yield* cache.write("cache:short-lived", { name: "short-lived", count: 3 }, 1);
        const beforeClockAdvance = yield* cache.read("cache:short-lived", CacheValue);
        yield* TestClock.adjust("5 millis");
        const afterClockAdvance = yield* cache.read("cache:short-lived", CacheValue);

        return { expired, persistent, beforeClockAdvance, afterClockAdvance };
      }).pipe(Effect.provide(runtime.layer), Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      expired: null,
      persistent: { name: "persistent", count: 2 },
      beforeClockAdvance: { name: "short-lived", count: 3 },
      afterClockAdvance: null,
    });
  });

  test("FileSystem double keeps file and directory state mutually exclusive", async () => {
    const runtime = makeTestRuntime({ bootstrap: "minimal" });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem;

        yield* fileSystem.mkdir("/d");
        const existsAfterMkdir = yield* fileSystem.exists("/d");
        const dirStat = yield* fileSystem.stat("/d");
        const dirLstat = yield* fileSystem.lstat("/d");
        yield* fileSystem.write("/d", "payload");
        const fileStat = yield* fileSystem.stat("/d");
        const fileLstat = yield* fileSystem.lstat("/d");
        yield* fileSystem.mkdir("/d");
        const dirAgainStat = yield* fileSystem.stat("/d");
        const fileAfterMkdir = runtime.files.get("/d");

        return { existsAfterMkdir, dirStat, dirLstat, fileStat, fileLstat, dirAgainStat, fileAfterMkdir };
      }).pipe(Effect.provide(runtime.layer)),
    );

    expect(result.existsAfterMkdir).toBe(true);
    expect(result.dirStat).toMatchObject({ isDirectory: true, isFile: false });
    expect(result.dirLstat).toMatchObject({ isDirectory: true, isFile: false, isSymbolicLink: false });
    expect(result.fileStat).toMatchObject({ isDirectory: false, isFile: true, size: "payload".length });
    expect(result.fileLstat).toMatchObject({ isDirectory: false, isFile: true, isSymbolicLink: false });
    expect(result.dirAgainStat).toMatchObject({ isDirectory: true, isFile: false, size: 0 });
    expect(result.fileAfterMkdir).toBeUndefined();
  });

  test.each(["sub", "..workspace"])(
    "PluginTrustStore double accepts %s below the authoring root but rejects traversal",
    async (name) => {
      const runtime = makeTestRuntime({ bootstrap: "minimal" });

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const trustStore = yield* PluginTrustStore;

          yield* trustStore.trustAuthoringRoot("/trusted");
          const root = yield* trustStore.isAuthoringRootTrusted("/trusted");
          const child = yield* trustStore.isAuthoringRootTrusted(`/trusted/${name}`);
          const escaped = yield* trustStore.isAuthoringRootTrusted("/trusted/../evil");

          return { root, child, escaped };
        }).pipe(Effect.provide(runtime.layer)),
      );

      expect(result).toEqual({ root: true, child: true, escaped: false });
    },
  );

  describe("bootstrap levels provide every tag", () => {
    const bootstrapCases = [
      {
        bootstrap: "minimal",
        verify: async () => {
          const context = await Effect.runPromise(
            Effect.scoped(Layer.build(provideTestRuntime({ bootstrap: "minimal" }))),
          );

          expect(Context.get(context, Logger)).toBeDefined();
          expect(Context.get(context, Renderer)).toBeDefined();
          expect(Context.get(context, Telemetry)).toBeDefined();
          expect(Context.get(context, ConfigService)).toBeDefined();
          expect(Context.get(context, EventService)).toBeDefined();
          expect(Context.get(context, DeprecationService)).toBeDefined();
          expect(Context.get(context, PluginTrustStore)).toBeDefined();
          expect(Context.get(context, CacheService)).toBeDefined();
          expect(Context.get(context, FileSystem)).toBeDefined();
          expect(Context.get(context, PrivilegeService)).toBeDefined();
          expect(Context.get(context, SecretStore)).toBeDefined();
          expect(Context.get(context, ProcessRunner)).toBeDefined();
        },
      },
      {
        bootstrap: "provider",
        verify: async () => {
          const context = await Effect.runPromise(
            Effect.scoped(Layer.build(provideTestRuntime({ bootstrap: "provider" }))),
          );

          expect(Context.get(context, Logger)).toBeDefined();
          expect(Context.get(context, Renderer)).toBeDefined();
          expect(Context.get(context, Telemetry)).toBeDefined();
          expect(Context.get(context, ConfigService)).toBeDefined();
          expect(Context.get(context, EventService)).toBeDefined();
          expect(Context.get(context, DeprecationService)).toBeDefined();
          expect(Context.get(context, PluginTrustStore)).toBeDefined();
          expect(Context.get(context, CacheService)).toBeDefined();
          expect(Context.get(context, FileSystem)).toBeDefined();
          expect(Context.get(context, PrivilegeService)).toBeDefined();
          expect(Context.get(context, SecretStore)).toBeDefined();
          expect(Context.get(context, ProcessRunner)).toBeDefined();
          expect(Context.get(context, PluginRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProviderRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProvider)).toBeDefined();
          expect(Context.get(context, GlobalAppService)).toBeDefined();
        },
      },
      {
        bootstrap: "global",
        verify: async () => {
          const context = await Effect.runPromise(
            Effect.scoped(Layer.build(provideTestRuntime({ bootstrap: "global" }))),
          );

          expect(Context.get(context, Logger)).toBeDefined();
          expect(Context.get(context, Renderer)).toBeDefined();
          expect(Context.get(context, Telemetry)).toBeDefined();
          expect(Context.get(context, ConfigService)).toBeDefined();
          expect(Context.get(context, EventService)).toBeDefined();
          expect(Context.get(context, DeprecationService)).toBeDefined();
          expect(Context.get(context, PluginTrustStore)).toBeDefined();
          expect(Context.get(context, CacheService)).toBeDefined();
          expect(Context.get(context, FileSystem)).toBeDefined();
          expect(Context.get(context, PrivilegeService)).toBeDefined();
          expect(Context.get(context, SecretStore)).toBeDefined();
          expect(Context.get(context, ProcessRunner)).toBeDefined();
          expect(Context.get(context, PluginRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProviderRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProvider)).toBeDefined();
          expect(Context.get(context, GlobalAppService)).toBeDefined();
          expect(Context.get(context, AppPlanner)).toBeDefined();
        },
      },
      {
        bootstrap: "scratch",
        verify: async () => {
          const context = await Effect.runPromise(
            Effect.scoped(Layer.build(provideTestRuntime({ bootstrap: "scratch" }))),
          );

          expect(Context.get(context, Logger)).toBeDefined();
          expect(Context.get(context, Renderer)).toBeDefined();
          expect(Context.get(context, Telemetry)).toBeDefined();
          expect(Context.get(context, ConfigService)).toBeDefined();
          expect(Context.get(context, EventService)).toBeDefined();
          expect(Context.get(context, DeprecationService)).toBeDefined();
          expect(Context.get(context, PluginTrustStore)).toBeDefined();
          expect(Context.get(context, CacheService)).toBeDefined();
          expect(Context.get(context, FileSystem)).toBeDefined();
          expect(Context.get(context, PrivilegeService)).toBeDefined();
          expect(Context.get(context, SecretStore)).toBeDefined();
          expect(Context.get(context, ProcessRunner)).toBeDefined();
          expect(Context.get(context, PluginRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProviderRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProvider)).toBeDefined();
          expect(Context.get(context, GlobalAppService)).toBeDefined();
          expect(Context.get(context, AppPlanner)).toBeDefined();
          expect(Context.get(context, LandofileService)).toBeDefined();
          expect(Context.get(context, ScratchAppService)).toBeDefined();
          expect(Context.get(context, ScratchRegistry)).toBeDefined();
          expect(Context.get(context, ScratchResourceScanner)).toBeDefined();
        },
      },
      {
        bootstrap: "app",
        verify: async () => {
          const context = await Effect.runPromise(
            Effect.scoped(Layer.build(provideTestRuntime({ bootstrap: "app" }))),
          );

          expect(Context.get(context, Logger)).toBeDefined();
          expect(Context.get(context, Renderer)).toBeDefined();
          expect(Context.get(context, Telemetry)).toBeDefined();
          expect(Context.get(context, ConfigService)).toBeDefined();
          expect(Context.get(context, EventService)).toBeDefined();
          expect(Context.get(context, DeprecationService)).toBeDefined();
          expect(Context.get(context, PluginTrustStore)).toBeDefined();
          expect(Context.get(context, CacheService)).toBeDefined();
          expect(Context.get(context, FileSystem)).toBeDefined();
          expect(Context.get(context, PrivilegeService)).toBeDefined();
          expect(Context.get(context, SecretStore)).toBeDefined();
          expect(Context.get(context, ProcessRunner)).toBeDefined();
          expect(Context.get(context, PluginRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProviderRegistry)).toBeDefined();
          expect(Context.get(context, RuntimeProvider)).toBeDefined();
          expect(Context.get(context, GlobalAppService)).toBeDefined();
          expect(Context.get(context, AppPlanner)).toBeDefined();
          expect(Context.get(context, LandofileService)).toBeDefined();
          expect(Context.get(context, CommandRegistry)).toBeDefined();
          expect(Context.get(context, ToolingEngine)).toBeDefined();
          expect(Context.get(context, FileSyncEngine)).toBeDefined();
        },
      },
    ] as const;

    for (const { bootstrap, verify } of bootstrapCases) {
      test(`${bootstrap} provides every expected tag`, verify);
    }

    test("default app test runtime plans its in-memory Landofile with decoded metadata", async () => {
      const runtime = makeTestRuntime({ bootstrap: "app" });
      const plan = await Effect.runPromise(
        Effect.gen(function* () {
          const landofile = yield* LandofileService;
          return yield* planWithCapabilities(yield* landofile.discover, TestRuntimeProvider.capabilities);
        }).pipe(Effect.provide(runtime.layer)),
      );

      expect(plan.name).toBe("test-runtime-app");
      expect(plan.primaryService).toBe(ServiceName.make("appserver"));
      expect(Object.keys(plan.services)).toEqual(["appserver"]);
      const encoded = Schema.encodeSync(CurrentExecutableAppPlan)(plan);
      const metadata = {
        resolvedAt: "2026-06-01T00:00:00.000Z",
        source: "@lando/core/testing",
        runtime: 4,
      } as const;
      expect(encoded.metadata).toEqual(metadata);
      expect(encoded.services.appserver?.metadata).toEqual(metadata);
      expect(
        Schema.encodeSync(CurrentExecutableAppPlan)(
          Schema.decodeUnknownSync(CurrentExecutableAppPlan)(encoded, { onExcessProperty: "error" }),
        ),
      ).toEqual(encoded);
    });

    test("independent runtimes are deterministic and stay in memory", async () => {
      const virtualPath = "/__lando-test-runtime-deterministic__/file.txt";

      const run = async () => {
        const runtime = makeTestRuntime({ bootstrap: "minimal" });
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem;
            const logger = yield* Logger;
            const renderer = yield* Renderer;

            yield* fileSystem.writeFile(virtualPath, "payload");
            const content = yield* fileSystem.readFile(virtualPath);
            yield* logger.info("deterministic", { content });
            yield* renderer.output.stdout(`content=${content}`);

            return { content, fileInMemory: runtime.files.get(virtualPath) };
          }).pipe(Effect.provide(runtime.layer)),
        );

        return { result, calls: structuredClone(runtime.calls) };
      };

      const first = await run();
      const second = await run();

      expect(first).toEqual(second);
      expect(first.result).toEqual({ content: "payload", fileInMemory: "payload" });
      expect(first.calls.logger).toEqual([
        { level: "info", message: "deterministic", data: { content: "payload" } },
      ]);
      expect(first.calls.renderer).toEqual([{ stream: "stdout", chunk: "content=payload" }]);
      expect(existsSync(virtualPath)).toBe(false);
    });
  });

  test("scratch registry double preserves detach through stale writes and rejects illegal transitions", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* ScratchRegistry;
        const original = {
          id: "scratch-detach",
          source: { kind: "fork" as const },
          isolate: "full" as const,
          detached: false,
          rootPath: "/scratch/root",
          layout: "managed" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        yield* registry.upsert("acquire", original);
        yield* registry.upsert("detach", original);
        yield* registry.upsert("mark-running", original);
        const running = yield* registry.get(original.id);
        yield* registry.upsert("mark-pending-cleanup", original);
        const rejected = yield* registry.upsert("mark-running", original).pipe(Effect.result);
        return { running, rejected };
      }).pipe(Effect.provide(provideTestRuntime({ bootstrap: "scratch" }))),
    );

    expect(result.running).toMatchObject({ detached: true, status: "running" });
    expect(result.rejected._tag).toBe("Failure");
    if (result.rejected._tag === "Failure") {
      expect(result.rejected.failure).toMatchObject({ _tag: "ScratchAppError", operation: "registry.write" });
    }
  });

  test("scratch bootstrap keeps scratch service and registry doubles consistent", async () => {
    const layer = provideTestRuntime({ bootstrap: "scratch" });

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scratch = yield* ScratchAppService;
          const registry = yield* ScratchRegistry;

          const handle = yield* scratch.acquire({
            source: { kind: "recipe", ref: "empty" },
            detached: true,
            isolate: "full",
          });
          const resolved = yield* scratch.resolveById(handle.id);
          const summaries = yield* scratch.list();
          const registryEntry = yield* registry.get(handle.id);
          const registryEntries = yield* registry.list();
          const registryEnvelope = yield* registry.read();
          yield* scratch.destroy(handle.id);
          const summariesAfterDestroy = yield* scratch.list();
          const registryEntriesAfterDestroy = yield* registry.list();

          return {
            handle,
            resolved,
            summaries,
            registryEntry,
            registryEntries,
            registryEnvelope,
            summariesAfterDestroy,
            registryEntriesAfterDestroy,
          };
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(result.resolved).toEqual(result.handle);
    expect(result.summaries).toHaveLength(1);
    expect(result.summaries[0]?.id).toBe(result.handle.id);
    expect(result.registryEntry).toEqual(result.registryEntries[0]);
    expect(result.registryEntries).toEqual(result.registryEnvelope.entries);
    expect(result.registryEntry).toMatchObject({
      id: result.handle.id,
      source: result.summaries[0]?.source,
      isolate: result.summaries[0]?.mode,
      detached: true,
      rootPath: String(result.summaries[0]?.app.root),
      status: "running",
      createdAt: result.summaries[0]?.created,
      updatedAt: result.summaries[0]?.created,
    });
    expect(result.summariesAfterDestroy).toEqual([]);
    expect(result.registryEntriesAfterDestroy).toEqual([]);
  });

  test("provider bootstrap supports RuntimeProvider overrides", async () => {
    const injectedProvider = { ...TestRuntimeProvider, id: "injected-test" };

    const context = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          provideTestRuntime({
            bootstrap: "provider",
            with: { RuntimeProvider: injectedProvider },
          }),
        ),
      ),
    );
    const provider = Context.get(context, RuntimeProvider);

    expect(provider.id).toBe("injected-test");
  });

  test("re-exported TestRuntimeProvider passes the provider contract", () =>
    Effect.runPromise(runProviderContract(TestRuntimeProvider)).then((result) => {
      expect(result).toBeUndefined();
    }));

  test("provider bootstrap resolves a contract-valid RuntimeProvider from the layer", async () => {
    const context = await Effect.runPromise(
      Effect.scoped(Layer.build(provideTestRuntime({ bootstrap: "provider" }))),
    );
    const provider = Context.get(context, RuntimeProvider);

    const contractResult = await Effect.runPromise(runProviderContract(provider));
    expect(contractResult).toBeUndefined();

    const matrixReport = await Effect.runPromise(
      runProviderContractMatrix({
        providerName: "LayerResolvedTestRuntimeProvider",
        cells: [
          {
            platform: "linux",
            supported: true,
            factory: () => Effect.succeed({ ...provider, platform: "linux" }),
          },
          {
            platform: "darwin",
            supported: false,
            skipReason: "AC3 only exercises the layer-resolved provider on linux",
          },
          {
            platform: "win32",
            supported: false,
            skipReason: "AC3 only exercises the layer-resolved provider on linux",
          },
          {
            platform: "wsl",
            supported: false,
            skipReason: "AC3 only exercises the layer-resolved provider on linux",
          },
        ],
      }),
    );

    expect(matrixReport.providerName).toBe("LayerResolvedTestRuntimeProvider");
    expect(matrixReport.results.map((r) => `${r.platform}:${r.outcome}`)).toEqual([
      "linux:passed",
      "darwin:skipped",
      "win32:skipped",
      "wsl:skipped",
    ]);
  });

  test("matrix: TestRuntimeProvider is portable across linux / darwin / win32", async () => {
    const report = await Effect.runPromise(
      runProviderContractMatrix({
        providerName: "TestRuntimeProvider",
        cells: [
          {
            platform: "linux",
            supported: true,
            factory: () => Effect.succeed({ ...TestRuntimeProvider, platform: "linux" }),
          },
          {
            platform: "darwin",
            supported: true,
            factory: () => Effect.succeed({ ...TestRuntimeProvider, platform: "darwin" }),
          },
          {
            platform: "win32",
            supported: true,
            factory: () => Effect.succeed({ ...TestRuntimeProvider, platform: "win32" }),
          },
          { platform: "wsl", supported: false, skipReason: "TestRuntimeProvider tracks host OS cells only" },
        ],
      }),
    );

    expect(report.providerName).toBe("TestRuntimeProvider");
    expect(report.results.map((r) => `${r.platform}:${r.outcome}`)).toEqual([
      "linux:passed",
      "darwin:passed",
      "win32:passed",
      "wsl:skipped",
    ]);
  });
});
