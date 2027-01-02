import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as DeprecationServiceLayer from "@lando/engine/deprecation/service";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import * as LandoEventService from "@lando/engine/services/event-service";
import { approveProjectPlugins } from "@lando/engine/testing/project-plugins";
import { makeMcpAllowPolicy } from "@lando/mcp/catalog";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { makeLandoPaths, makeLandoPathsFromRoots } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { PluginManifest } from "@lando/sdk/schema";
import { PathsService, PluginState, Renderer, StateStore } from "@lando/sdk/services";
import * as StateStoreLayer from "@lando/state-store/service";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import { builtInEntryForSpec } from "../../src/cli/built-in-command-registry.ts";
import { mcpRegistryWithPlugins } from "../../src/cli/commands/meta/mcp-plugins.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { specOwnerPolicy, splitCommandTokens } from "../../src/cli/invocation-parse.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog.ts";
import { withPluginCommandState } from "../../src/cli/plugin-command-state.ts";
import { pluginFlagDefinitions } from "../../src/cli/plugin-flag-definitions.ts";
import { runCli } from "../../src/cli/run.ts";
import { tryPluginOwnedCommand } from "../../src/cli/run-plugin-owned-command.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { serviceLayer } from "../../src/mcp-command-executor.ts";
import { processInvocationContext } from "../../src/runtime/invocation-context.ts";

const silentRenderer = Renderer.of({
  id: "test",
  capabilities: RENDERER_CAPABILITIES_NONE,
  message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
  output: { stdout: () => Effect.void, stderr: () => Effect.void, document: () => Effect.void },
});

const CounterSchema = Schema.Struct({ count: Schema.Int, owner: Schema.String });

const withTempRoot = async <A>(run: (root: string) => Promise<A>): Promise<A> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-plugin-cmd-state-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const envForRoot = (userDataRoot: string) => ({
  ...process.env,
  LANDO_USER_CONF_ROOT: join(userDataRoot, "conf"),
  LANDO_USER_CACHE_ROOT: join(userDataRoot, "cache"),
  LANDO_USER_DATA_ROOT: userDataRoot,
  LANDO_SYSTEM_PLUGIN_ROOT: join(userDataRoot, "system"),
});

const rootsFor = (userDataRoot: string) => ({
  userConfRoot: join(userDataRoot, "conf"),
  userCacheRoot: join(userDataRoot, "cache"),
  userDataRoot,
  systemPluginRoot: join(userDataRoot, "system"),
});

const runCliCommand = async (
  userDataRoot: string,
  pluginName: string,
  spec: ExecutableCommandSpec<unknown, unknown, unknown>,
) => {
  const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
  const exitCodes: number[] = [];
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed({
        commands: [
          {
            id: spec.id,
            descriptor: { id: spec.id, summary: spec.summary ?? "Fixture command." },
            load: async () => spec as ExecutableCommandSpec,
            pluginName,
            source: "explicit",
          },
        ],
        plugins: [],
        globalPlugins: [],
        certificateAuthorities: [],
        hostContext: Context.empty(),
      }),
    context: {
      ...processInvocationContext(),
      env: envForRoot(userDataRoot),
      io,
      setExitCode: (code) => exitCodes.push(code),
    },
  });
  const row = await catalog.resolve(spec.id);
  if (row === undefined || "unavailable" in row || row.spec === undefined)
    throw new Error(`Could not resolve ${spec.id}`);
  const tokens = splitCommandTokens([], specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;
  await tryPluginOwnedCommand(spec.id, row, tokens, undefined, catalog, {
    ...DEFAULT_CLI_OUTPUT_SELECTION,
    resultFormat: "json",
    rendererMode: "plain",
  });
  return { exitCode: exitCodes.at(-1) ?? 0, envelope: JSON.parse(io.stdout()) as Record<string, unknown> };
};

type WorkerMode = "shared" | "exclusive";
type WorkerTarget = {
  readonly plugin?: string;
  readonly key?: string;
  readonly mode?: WorkerMode;
};

const spawnWorker = (userDataRoot: string, action: "hold" | "probe", target: WorkerTarget) => {
  const held = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures", "plugin-command-lock-worker.ts"),
      userDataRoot,
      target.plugin ?? "@example/alpha",
      target.key ?? "ws-1",
      action,
      target.mode ?? "",
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      ipc: (message: unknown) => {
        if (message === "held") held.resolve();
        if (message === "interrupted") interrupted.resolve();
      },
    },
  );
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const result = Promise.all([
    child.exited.finally(() => clearTimeout(watchdog)),
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const waitSignal = (signal: Promise<void>, label: string) => {
    const timeout = AbortSignal.timeout(10_000);
    return Promise.race([
      signal,
      result.then(([code, stdout, stderr]) => {
        throw new Error(`CLI worker exited (${code}) before ${label}:\n${stdout}\n${stderr}`);
      }),
      new Promise<never>((_, reject) => {
        timeout.addEventListener(
          "abort",
          () => reject(new Error(`CLI worker timed out waiting for ${label}`)),
          {
            once: true,
          },
        );
      }),
    ]);
  };
  return {
    child,
    result,
    held: () => waitSignal(held.promise, "held"),
    interrupt: () => {
      const done = waitSignal(interrupted.promise, "interrupted");
      child.send("interrupt");
      return done;
    },
  };
};

describe("PluginState in CLI plugin command dispatch", () => {
  test("competing CLI plugin commands share readers, exclude writers, isolate namespaces and keys, and release on cancel or kill", async () => {
    await withTempRoot(async (root) => {
      const children: ReturnType<typeof spawnWorker>[] = [];
      const hold = async (target: WorkerTarget = {}) => {
        const worker = spawnWorker(root, "hold", target);
        children.push(worker);
        await worker.held();
        return worker;
      };
      const probe = async (target: WorkerTarget = {}) => {
        const worker = spawnWorker(root, "probe", target);
        children.push(worker);
        const [exitCode, stdout, stderr] = await worker.result;
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        return JSON.parse(stdout) as {
          readonly exitCode: number;
          readonly envelope: Record<string, unknown>;
        };
      };
      try {
        // Two shared readers coexist while an exclusive writer is blocked nonblocking.
        const readerA = await hold({ mode: "shared" });
        const readerB = await hold({ mode: "shared" });
        expect(await probe({ mode: "exclusive" })).toMatchObject({
          exitCode: 1,
          envelope: {
            ok: false,
            error: { _tag: "StateStoreError", reason: "lock", lockFailure: "timeout", timeoutMs: 0 },
          },
        });
        // Another key and another plugin are independent.
        expect(await probe({ key: "ws-2", mode: "exclusive" })).toMatchObject({
          exitCode: 0,
          envelope: { ok: true, result: { outcome: "acquired" } },
        });
        expect(await probe({ plugin: "@example/beta", mode: "exclusive" })).toMatchObject({
          exitCode: 0,
          envelope: { ok: true, result: { outcome: "acquired" } },
        });

        // Releasing one reader still blocks a writer until both release.
        readerA.child.stdin.end();
        expect((await readerA.result)[0]).toBe(0);
        expect(await probe()).toMatchObject({ exitCode: 1, envelope: { ok: false } });
        readerB.child.stdin.end();
        expect((await readerB.result)[0]).toBe(0);

        // Default mode is exclusive and excludes both readers and writers.
        const writer = await hold();
        expect(await probe({ mode: "shared" })).toMatchObject({
          exitCode: 1,
          envelope: { ok: false, error: { _tag: "StateStoreError", lockFailure: "timeout" } },
        });
        expect(await probe({ mode: "exclusive" })).toMatchObject({
          exitCode: 1,
          envelope: { ok: false, error: { _tag: "StateStoreError", lockFailure: "timeout" } },
        });

        // Cancelling the writer releases the lock while the process is still alive.
        await writer.interrupt();
        expect(await probe({ mode: "exclusive" })).toMatchObject({
          exitCode: 0,
          envelope: { ok: true, result: { outcome: "acquired" } },
        });
        writer.child.stdin.end();
        expect((await writer.result)[0]).toBe(0);

        // Killing a shared holder releases its kernel lock.
        const doomed = await hold({ mode: "shared" });
        expect(await probe({ mode: "exclusive" })).toMatchObject({ exitCode: 1, envelope: { ok: false } });
        doomed.child.kill("SIGKILL");
        expect((await doomed.result)[0]).not.toBe(0);
        expect(await probe({ mode: "exclusive" })).toMatchObject({
          exitCode: 0,
          envelope: { ok: true, result: { outcome: "acquired" } },
        });
      } finally {
        for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
        await Promise.all(children.map(({ result }) => result));
      }
    });
  }, 45_000);

  test("isolates plugin buckets per plugin id and from core StateStore", async () => {
    await withTempRoot(async (root) => {
      // Seed a core StateStore bucket with the same key ("state.json") under userData.
      await Effect.runPromise(
        Effect.gen(function* () {
          const coreStore = yield* StateStore;
          const coreBucket = yield* coreStore.open({
            root: "userData",
            key: "state.json",
            schema: CounterSchema,
            version: 1,
            lock: "advisory",
          });
          yield* coreBucket.set({ count: 999, owner: "core" });
        }).pipe(Effect.provide(StateStoreLayer.layerAt(rootsFor(root)))),
      );

      const writeAndRead = (
        id: string,
        count: number,
      ): ExecutableCommandSpec<unknown, unknown, PluginState> => ({
        id,
        summary: "Read then write plugin state.",
        namespace: "fixture",
        bootstrap: "minimal",
        resultSchema: Schema.Struct({
          before: Schema.NullOr(CounterSchema),
          after: Schema.NullOr(CounterSchema),
          path: Schema.String,
        }),
        run: () =>
          Effect.gen(function* () {
            const state = yield* PluginState;
            const bucket = yield* state.open({
              key: "state.json",
              schema: CounterSchema,
              version: 1,
              lock: "advisory",
            });
            const before = yield* bucket.get;
            yield* bucket.set({ count, owner: id });
            const after = yield* bucket.get;
            return { before, after, path: bucket.path };
          }),
      });

      const first = await runCliCommand(root, "@example/alpha", writeAndRead("fixture:alpha", 1));
      const second = await runCliCommand(root, "@example/beta", writeAndRead("fixture:beta", 2));
      const third = await runCliCommand(root, "@example/alpha", writeAndRead("fixture:alpha", 3));

      expect(first.exitCode).toBe(0);
      expect(first.envelope).toMatchObject({
        ok: true,
        result: {
          before: null,
          after: { count: 1, owner: "fixture:alpha" },
          path: join(root, "plugin-state", "@example", "alpha", "state.json"),
        },
      });
      // Beta sees null, never alpha's or core's record.
      expect(second.exitCode).toBe(0);
      expect(second.envelope).toMatchObject({
        ok: true,
        result: {
          before: null,
          after: { count: 2, owner: "fixture:beta" },
          path: join(root, "plugin-state", "@example", "beta", "state.json"),
        },
      });
      // Alpha still reads its own prior write, and core's record stays untouched.
      expect(third.exitCode).toBe(0);
      expect(third.envelope).toMatchObject({
        ok: true,
        result: {
          before: { count: 1, owner: "fixture:alpha" },
          after: { count: 3, owner: "fixture:alpha" },
        },
      });
      const coreAfter = await Effect.runPromise(
        Effect.gen(function* () {
          const coreStore = yield* StateStore;
          const coreBucket = yield* coreStore.open({
            root: "userData",
            key: "state.json",
            schema: CounterSchema,
            version: 1,
            lock: "advisory",
          });
          return yield* coreBucket.get;
        }).pipe(Effect.provide(StateStoreLayer.layerAt(rootsFor(root)))),
      );
      expect(coreAfter).toEqual({ count: 999, owner: "core" });
    });
  }, 15_000);

  test("fails closed at bootstrap none and for unsafe plugin ids without escaping plugins root", async () => {
    await withTempRoot(async (root) => {
      const noneSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "fixture:none",
        summary: "Reads state at none.",
        namespace: "fixture",
        bootstrap: "none",
        resultSchema: Schema.Unknown,
        run: () =>
          Effect.flatMap(PluginState, (state) => state.withLock("ws-1", Effect.void, { timeoutMs: 0 })),
      };
      const noneResult = await runCliCommand(root, "@example/alpha", noneSpec);
      expect(noneResult.exitCode).toBe(1);
      expect(noneResult.envelope).toMatchObject({
        ok: false,
        error: {
          _tag: "StateStoreError",
          reason: "io",
          remediation: expect.stringContaining('bootstrap "minimal"'),
        },
      });

      const unsafeNoneResult = await runCliCommand(root, "../operation-locks", noneSpec);
      expect(unsafeNoneResult.exitCode).toBe(1);
      expect(unsafeNoneResult.envelope).toMatchObject({
        ok: false,
        error: { _tag: "StateStoreError", reason: "path" },
      });

      const ambientStore = {
        open: () => Effect.die(new Error("ambient PluginState leaked")),
        withLock: () => Effect.die(new Error("ambient PluginState leaked")),
      };
      const belowMinimal = await Effect.runPromise(
        Effect.result(
          withPluginCommandState(
            "@example/alpha",
            Effect.flatMap(PluginState, (state) => state.withLock("ws-1", Effect.void, { timeoutMs: 0 })),
          ).pipe(Effect.provideService(PluginState, ambientStore)),
        ),
      );
      expect(belowMinimal).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });

      const unsafeSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "fixture:unsafe",
        summary: "Attempts state with unsafe owner id.",
        namespace: "fixture",
        bootstrap: "minimal",
        resultSchema: Schema.Unknown,
        run: () =>
          Effect.flatMap(PluginState, (state) => state.withLock("ws-1", Effect.void, { timeoutMs: 0 })),
      };
      for (const badOwner of ["../operation-locks", "@lando", "registry.json"]) {
        const result = await runCliCommand(root, badOwner, unsafeSpec);
        expect(result.exitCode).toBe(1);
        expect(result.envelope).toMatchObject({
          ok: false,
          error: { _tag: "StateStoreError", reason: "path" },
        });
      }
      expect(await readdir(root)).not.toContain("operation-locks");
    });
  }, 15_000);
});

describe("PluginState in MCP plugin command dispatch", () => {
  const mcpFixture = (
    root: string,
    commands: ReadonlyArray<{ readonly pluginName: string; readonly spec: ExecutableCommandSpec }>,
  ) => {
    const roots = rootsFor(root);
    const paths = makeLandoPathsFromRoots(roots, "linux");
    const graph = {
      plugins: commands.map(({ pluginName, spec }) => ({
        manifest: Schema.decodeUnknownSync(PluginManifest)({
          name: pluginName,
          version: "1.0.0",
          api: 4,
          contributes: { commands: [{ id: spec.id, summary: spec.summary ?? "Fixture", mcpAllowed: true }] },
        }),
        source: "user" as const,
      })),
      globalPlugins: [],
      certificateAuthorities: [],
      hostContext: Context.empty(),
      commands: commands.map(({ pluginName, spec }) => ({
        id: spec.id,
        pluginName,
        source: "user" as const,
        descriptor: { id: spec.id, summary: spec.summary ?? "Fixture", mcpAllowed: true },
        load: async () => spec,
      })),
    };
    const appLayer = Layer.mergeAll(
      DeprecationServiceLayer.layer,
      LandoEventService.layerRuntime,
      StateStoreLayer.layerAt(roots),
      Layer.succeed(PathsService, paths),
    );
    return Layer.unwrap(
      mcpRegistryWithPlugins(
        { commandEntries: [] },
        makeMcpAllowPolicy({ defaults: [], allow: commands.map(({ spec }) => spec.id) }),
      ).pipe(
        Effect.provideService(PluginContributionGraph, graph),
        Effect.map((registry) =>
          serviceLayer.pipe(
            Layer.provide(
              Layer.succeed(McpRuntimeConfig, {
                builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
                cwd: process.cwd(),
                env: envForRoot(root),
                commandEntries: registry.commandEntries,
                defaultAllowlist: [],
                apps: testAppGenerations(appLayer),
              }),
            ),
          ),
        ),
      ),
    ).pipe(Layer.provide(RedactionService.layer));
  };

  test("isolates PluginState per plugin and releases locks on MCP cancellation", async () => {
    await withTempRoot(async (root) => {
      const entered = await Effect.runPromise(Deferred.make<void>());
      const holdSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "alpha:hold",
        namespace: "alpha",
        bootstrap: "minimal",
        resultSchema: Schema.Unknown,
        run: () =>
          Effect.flatMap(PluginState, (state) =>
            state.withLock(
              "ws-1",
              Effect.gen(function* () {
                const bucket = yield* state.open({
                  key: "state.json",
                  schema: CounterSchema,
                  version: 1,
                  lock: "advisory",
                });
                yield* bucket.set({ count: 10, owner: "alpha" });
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              }),
              { mode: "exclusive", timeoutMs: 0 },
            ),
          ),
      };
      const probeAlphaSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "alpha:probe",
        namespace: "alpha",
        bootstrap: "minimal",
        resultSchema: Schema.Unknown,
        run: () =>
          Effect.flatMap(PluginState, (state) =>
            state.withLock(
              "ws-1",
              Effect.gen(function* () {
                const bucket = yield* state.open({
                  key: "state.json",
                  schema: CounterSchema,
                  version: 1,
                  lock: "advisory",
                });
                return { acquired: true, stored: yield* bucket.get };
              }),
              { mode: "shared", timeoutMs: 0 },
            ),
          ),
      };
      const probeBetaSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "beta:probe",
        namespace: "beta",
        bootstrap: "minimal",
        resultSchema: Schema.Unknown,
        run: () =>
          Effect.flatMap(PluginState, (state) =>
            state.withLock(
              "ws-1",
              Effect.gen(function* () {
                const bucket = yield* state.open({
                  key: "state.json",
                  schema: CounterSchema,
                  version: 1,
                  lock: "advisory",
                });
                return { acquired: true, stored: yield* bucket.get };
              }),
              { mode: "exclusive", timeoutMs: 0 },
            ),
          ),
      };

      const noneMcpSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "alpha:none",
        namespace: "alpha",
        bootstrap: "none",
        resultSchema: Schema.Unknown,
        run: () =>
          Effect.flatMap(PluginState, (state) =>
            state.withLock("ws-1", Effect.succeed(true), { timeoutMs: 0 }),
          ),
      };

      const layer = mcpFixture(root, [
        { pluginName: "@example/alpha", spec: holdSpec as ExecutableCommandSpec },
        { pluginName: "@example/alpha", spec: probeAlphaSpec as ExecutableCommandSpec },
        { pluginName: "@example/alpha", spec: noneMcpSpec as ExecutableCommandSpec },
        { pluginName: "@example/beta", spec: probeBetaSpec as ExecutableCommandSpec },
      ]);

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* McpService;
            const client = yield* startStdioClient(
              service.serve({
                transport: "stdio",
                allow: ["alpha:hold", "alpha:probe", "alpha:none", "beta:probe"],
              }),
            );
            const holdCall = yield* client.sendRequest("tools/call", { name: "alpha:hold", arguments: {} });
            yield* Deferred.await(entered);

            // Alpha's own shared probe is blocked by alpha's exclusive lock.
            const blocked = yield* client.request("tools/call", { name: "alpha:probe", arguments: {} });
            expect(blocked).toMatchObject({
              result: {
                structuredContent: {
                  ok: false,
                  error: { _tag: "StateStoreError", reason: "lock", lockFailure: "timeout", timeoutMs: 0 },
                },
              },
            });

            // Beta's exclusive probe on the same key succeeds and sees null state.
            const isolated = yield* client.request("tools/call", { name: "beta:probe", arguments: {} });
            expect(isolated).toMatchObject({
              result: {
                isError: false,
                structuredContent: { ok: true, result: { acquired: true, stored: null } },
              },
            });

            // Cancelling alpha:hold releases its lock so alpha:probe now succeeds and sees alpha's stored record.
            yield* client.cancel(holdCall.id);
            const acquired = yield* client.request("tools/call", { name: "alpha:probe", arguments: {} });
            expect(acquired).toMatchObject({
              result: {
                isError: false,
                structuredContent: {
                  ok: true,
                  result: { acquired: true, stored: { count: 10, owner: "alpha" } },
                },
              },
            });
            // A bootstrap: "none" command fails closed over MCP too, even though MCP runs at app tier.
            const noneRefused = yield* client.request("tools/call", { name: "alpha:none", arguments: {} });
            expect(noneRefused).toMatchObject({
              result: {
                structuredContent: {
                  ok: false,
                  error: { _tag: "StateStoreError", reason: "io", operation: "withLock" },
                },
              },
            });
            yield* client.close;
            yield* Fiber.await(client.fiber);
          }).pipe(Effect.provide(layer)),
        ),
      );
    });
  }, 15_000);
});

describe("PluginState in event step execution", () => {
  test("binds each plugin step to its own PluginState and never leaks an outer plugin's store", async () => {
    await withTempRoot(async (root) => {
      const roots = rootsFor(root);
      const paths = makeLandoPathsFromRoots(roots, "linux");
      let builtInSawPluginState = false;
      const builtInSpec: LandoCommandSpec = {
        id: "app:check-isolation",
        summary: "Verify built-ins do not inherit an outer plugin state store.",
        namespace: "app",
        bootstrap: "minimal",
        resultSchema: Schema.Struct({ sawPluginState: Schema.Boolean }),
        run: () =>
          Effect.map(Effect.serviceOption(PluginState), (option) => {
            builtInSawPluginState = Option.isSome(option);
            return { sawPluginState: builtInSawPluginState };
          }),
      };

      const readWriteSpec = (
        id: string,
        owner: string,
      ): ExecutableCommandSpec<unknown, unknown, PluginState> => ({
        id,
        summary: "Read and write plugin state.",
        namespace: id.split(":", 1)[0] ?? "fixture",
        bootstrap: "minimal",
        resultSchema: Schema.Struct({ path: Schema.String, before: Schema.NullOr(CounterSchema) }),
        run: () =>
          Effect.gen(function* () {
            const state = yield* PluginState;
            const bucket = yield* state.open({
              key: "state.json",
              schema: CounterSchema,
              version: 1,
              lock: "advisory",
            });
            const before = yield* bucket.get;
            yield* bucket.set({ count: 1, owner });
            return { path: bucket.path, before };
          }),
      });

      const alphaSpec = readWriteSpec("alpha:step", "alpha");
      const betaSpec = readWriteSpec("beta:step", "beta");
      const noneEventSpec: ExecutableCommandSpec<unknown, unknown, PluginState> = {
        id: "alpha:none-step",
        summary: "Fail closed when bootstrap is none.",
        namespace: "alpha",
        bootstrap: "none",
        resultSchema: Schema.Boolean,
        run: () =>
          Effect.flatMap(PluginState, (state) =>
            state.withLock("step", Effect.succeed(true), { timeoutMs: 0 }),
          ),
      };

      const runtimeLayer = Layer.mergeAll(
        StateStoreLayer.layerAt(roots),
        Layer.succeed(PathsService, paths),
        Layer.succeed(Renderer, silentRenderer),
        Layer.succeed(RedactionService, makeRedactionService()),
        Layer.succeed(PluginContributionGraph, {
          plugins: [],
          globalPlugins: [],
          certificateAuthorities: [],
          hostContext: Context.empty(),
          commands: [
            {
              id: alphaSpec.id,
              pluginName: "@example/alpha",
              source: "explicit",
              descriptor: { id: alphaSpec.id, summary: alphaSpec.summary ?? "" },
              load: async () => alphaSpec as ExecutableCommandSpec,
            },
            {
              id: betaSpec.id,
              pluginName: "@example/beta",
              source: "explicit",
              descriptor: { id: betaSpec.id, summary: betaSpec.summary ?? "" },
              load: async () => betaSpec as ExecutableCommandSpec,
            },
            {
              id: noneEventSpec.id,
              pluginName: "@example/alpha",
              source: "explicit",
              descriptor: { id: noneEventSpec.id, summary: noneEventSpec.summary ?? "" },
              load: async () => noneEventSpec as ExecutableCommandSpec,
            },
          ],
        }),
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(runtimeLayer);
            const executor = makeEventCommandExecutor(Context.makeUnsafe<unknown>(context.mapUnsafe), [
              builtInEntryForSpec(builtInSpec),
            ]);

            const alphaResult = yield* executor.run({
              command: "alpha:step",
              flags: {},
              args: {},
              argv: [],
              cwd: root,
              returnValue: true,
            });
            expect(alphaResult.value).toEqual({
              path: join(root, "plugin-state", "@example", "alpha", "state.json"),
              before: null,
            });

            // Simulate an outer plugin fiber holding alpha's PluginState while dispatching beta and a built-in.
            const fakeOuterStore = {
              open: () => Effect.die(new Error("outer PluginState leaked")),
              withLock: () => Effect.die(new Error("outer PluginState leaked")),
            };
            const betaResult = yield* executor
              .run({
                command: "beta:step",
                flags: {},
                args: {},
                argv: [],
                cwd: root,
                returnValue: true,
              })
              .pipe(Effect.provideService(PluginState, fakeOuterStore));
            expect(betaResult.value).toEqual({
              path: join(root, "plugin-state", "@example", "beta", "state.json"),
              before: null,
            });

            const builtInExit = yield* Effect.exit(
              executor
                .run({
                  command: "app:check-isolation",
                  flags: {},
                  args: {},
                  argv: [],
                  cwd: root,
                  returnValue: true,
                })
                .pipe(Effect.provideService(PluginState, fakeOuterStore)),
            );
            expect(Exit.isSuccess(builtInExit)).toBe(true);
            expect(builtInSawPluginState).toBe(false);

            // A bootstrap: "none" plugin command fails closed in event steps too.
            const noneStepResult = yield* Effect.result(
              executor.run({
                command: "alpha:none-step",
                flags: {},
                args: {},
                argv: [],
                cwd: root,
                returnValue: true,
              }),
            );
            expect(noneStepResult).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "StateStoreError", reason: "io", operation: "withLock" },
            });
          }),
        ),
      );
    });
  }, 15_000);

  test("runCli reuses one invocation PrivateFileAccess across cache rebuild and plugin command locking", async () => {
    await withTempRoot(async (root) => {
      const appDir = join(root, "app");
      const plugins = join(appDir, ".lando", "plugins");
      const alphaDir = join(plugins, "alpha");
      const alphaName = "@example/shared-access";
      await mkdir(alphaDir, { recursive: true });
      await Promise.all([
        Bun.write(join(appDir, ".lando.yml"), "name: shared-access-app\n"),
        Bun.write(
          join(plugins, "registry.json"),
          JSON.stringify({ [alphaName]: { name: alphaName, version: "1.0.0", path: alphaDir } }),
        ),
        Bun.write(
          join(alphaDir, "package.json"),
          JSON.stringify({
            landoPlugin: {
              name: alphaName,
              version: "1.0.0",
              api: 4,
              entry: "index.ts",
              contributes: { commands: [{ id: "alpha:lock", summary: "Acquire plugin lock." }] },
            },
          }),
        ),
        Bun.write(
          join(alphaDir, "index.ts"),
          `import { PluginState } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
const spec = {
  id: "alpha:lock",
  namespace: "alpha",
  bootstrap: "minimal",
  resultSchema: Schema.Boolean,
  run: () => Effect.flatMap(PluginState, (state) => state.withLock("demo", Effect.succeed(true), { timeoutMs: 0 })),
};
export const commands = new Map([[spec.id, async () => spec]]);
`,
        ),
      ]);
      await approveProjectPlugins(appDir, makeLandoPaths({ env: envForRoot(join(root, "data")) }));
      const calls: Array<{ readonly op: "enforce" | "verify"; readonly path: string }> = [];
      const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
      const exitCodes: number[] = [];
      await runCli({
        argv: ["alpha:lock", "--format=json"],
        rootUrl: import.meta.url,
        context: {
          ...processInvocationContext(),
          cwd: appDir,
          env: envForRoot(join(root, "data")),
          io,
          setExitCode: (code) => exitCodes.push(code),
          privateFileAccess: {
            enforce: async (path) => {
              calls.push({ op: "enforce", path });
            },
            verify: async (path) => {
              calls.push({ op: "verify", path });
            },
          },
        },
      });
      expect(exitCodes.at(-1) ?? 0, io.stderr()).toBe(0);
      expect(JSON.parse(io.stdout())).toMatchObject({ ok: true, result: true });
      expect(calls.some((call) => call.op === "enforce" && call.path.includes("plan.bin"))).toBe(true);
      expect(calls.some((call) => call.op === "enforce" && call.path.endsWith("demo.lck"))).toBe(true);
      expect(calls.some((call) => call.op === "verify" && call.path.endsWith("demo.lck"))).toBe(true);
    });
  }, 15_000);

  test("withPluginCommandState prepares and migrates lazily on first PluginState use without caching failures", async () => {
    await withTempRoot(async (root) => {
      const legacyDir = join(root, "plugins", "@example", "lazy");
      const targetDir = join(root, "plugin-state", "@example", "lazy");
      await mkdir(legacyDir, { recursive: true });
      await Bun.write(
        join(legacyDir, "counter.json"),
        JSON.stringify({ version: 1, data: { count: 7, owner: "legacy" } }),
      );
      const hostPlatform =
        process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
      const paths = makeLandoPathsFromRoots(rootsFor(root), hostPlatform);
      const storeLayer = StateStoreLayer.layerAt(rootsFor(root));
      const runWith = <A, E>(effect: Effect.Effect<A, E, PluginState>) =>
        Effect.runPromise(
          Effect.scoped(
            withPluginCommandState("@example/lazy", effect, "minimal").pipe(
              Effect.provide(storeLayer),
              Effect.provideService(PathsService, paths),
            ),
          ),
        );

      // 1. Commands that never use PluginState do not touch or migrate legacy state.
      await runWith(Effect.succeed("idle"));
      expect(await Bun.file(join(legacyDir, "counter.json")).exists()).toBe(true);
      expect(await Bun.file(join(targetDir, "counter.json")).exists()).toBe(false);

      // 2. First PluginState use migrates legacy state and supports nested open inside withLock.
      const nested = await runWith(
        Effect.flatMap(PluginState, (state) =>
          state.withLock(
            "op",
            state
              .open({ key: "counter.json", schema: CounterSchema, version: 1, lock: "none" })
              .pipe(Effect.flatMap((bucket) => bucket.get)),
            { timeoutMs: 0 },
          ),
        ),
      );
      expect(nested).toEqual({ count: 7, owner: "legacy" });
      expect(await Bun.file(join(targetDir, "counter.json")).exists()).toBe(true);
      expect(await Bun.file(join(legacyDir, "counter.json")).exists()).toBe(false);

      // 3. A failed preparation is not cached on the PluginState instance after the obstacle is removed.
      const blockedRoot = join(root, "blocked");
      const outside = join(root, "outside");
      await mkdir(blockedRoot, { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(
        outside,
        join(blockedRoot, "plugin-state"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const blockedPaths = makeLandoPathsFromRoots(rootsFor(blockedRoot), hostPlatform);
      const blockedStoreLayer = StateStoreLayer.layerAt(rootsFor(blockedRoot));
      const outcome = await Effect.runPromise(
        Effect.scoped(
          withPluginCommandState(
            "@example/retry",
            Effect.gen(function* () {
              const state = yield* PluginState;
              const first = yield* Effect.result(
                state.open({ key: "state.json", schema: CounterSchema, version: 1, lock: "none" }),
              );
              yield* Effect.promise(() => rm(join(blockedRoot, "plugin-state"), { force: true }));
              const second = yield* Effect.result(
                state.open({ key: "state.json", schema: CounterSchema, version: 1, lock: "none" }),
              );
              return { first, second };
            }),
            "minimal",
          ).pipe(Effect.provide(blockedStoreLayer), Effect.provideService(PathsService, blockedPaths)),
        ),
      );
      expect(outcome.first).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "path", operation: "open" },
      });
      expect(outcome.second._tag).toBe("Success");
    });
  }, 15_000);
});
