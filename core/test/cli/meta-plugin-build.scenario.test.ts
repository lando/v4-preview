import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { FailureRoleAnnotation, failureOutcomeFromCause } from "@lando/sdk/command-result";
import { EventError, ProcessExecError } from "@lando/sdk/errors";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import { publishOptionalEvent } from "../../src/cli/commands/optional-event-publish.ts";
import { pluginBuild, renderPluginBuildResult } from "../../src/cli/commands/plugin-build.ts";
import { preflightPluginBuildReceipt } from "../../src/cli/commands/plugin-build-output";
import { pluginPublish } from "../../src/cli/commands/plugin-publish";
import { authoringManifestPins } from "../../src/plugins/authoring-kit";
import { loadWorkspaceAuthoringKit } from "../../src/plugins/authoring-kit/plan-source.ts";
import { parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config";
import { makeTestEventService } from "../../src/testing/test-runtime-events";
import { withProcess } from "../_support/process-runner.ts";
import { listTree } from "./_util/fs-tree.ts";
import { bundleOutput, declarationOutput, emitPluginBuildOutput } from "./_util/plugin-build-emit";

let root: string;

const recordingEventLayer = (events: LandoEvent[]) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event: LandoEvent) => Effect.sync(() => events.push(event)),
      subscribe: () => Stream.empty,
      subscribeQueue: Queue.unbounded<LandoEvent>(),
      waitFor: () => Effect.fail(new Error("not implemented")),
      waitForAny: () => Effect.fail(new Error("not implemented")),
      query: () => Effect.succeed([]),
    } as never),
  );

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const declarationConfigPattern = /^\.lando-plugin-build\.[0-9a-f-]+\.tsconfig\.json$/u;
const declarationConfigPath = (cmd: ReadonlyArray<string>): string => {
  const name = cmd.at(-1);
  if (name === undefined || !declarationConfigPattern.test(name)) {
    throw new Error(`Expected a unique declaration config path in ${cmd.join(" ")}`);
  }
  return join(root, name);
};
const declarationConfigs = async (): Promise<ReadonlyArray<string>> =>
  (await readdir(root)).filter((name) => declarationConfigPattern.test(name));
const replaceConfigWithDirectory = async (path: string): Promise<void> => {
  await rm(path);
  await mkdir(path);
  await writeFile(join(path, "marker"), "replacement\n");
};
const cleanupReasons = (cause: Cause.Cause<unknown>) =>
  cause.reasons.filter(
    (reason) =>
      !Cause.isInterruptReason(reason) &&
      Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation) === "cleanup",
  );

const writePlugin = async (dir: string, name = "@acme/lando-plugin-build") => {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name,
        version: "0.0.0",
        type: "module",
        exports: { ".": "./src/index.ts" },
        landoPlugin: {
          name,
          version: "0.0.0",
          api: 4,
          entry: "src/index.ts",
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(dir, "src", "index.ts"), "export const ok = true;\n");
};

const buildReceiptPath = ".lando-plugin-build/outputs.json";
const receiptFor = (project: string) =>
  JSON.stringify({ version: 1, root: project, completedAt: 1, files: [] });

const writePrivateReceipt = (project: string, contents: string) =>
  Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    const directory = join(project, ".lando-plugin-build");
    const receipt = join(project, buildReceiptPath);
    yield* Effect.promise(async () => {
      await mkdir(directory, { mode: 0o700 });
      if (process.platform === "win32") await access.enforce(directory, "directory");
      await writeFile(receipt, contents, { mode: 0o600 });
      if (process.platform === "win32") await access.enforce(receipt);
    });
  }).pipe(Effect.provide(PrivateFileAccessService.layer));

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-plugin-build-")));
});

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("meta:plugin:build command", () => {
  test.each(["malformed", "foreign"] as const)(
    "refuses a %s receipt before build, dry-run publish, or real publish spawns anything",
    async (kind) => {
      await writePlugin(root);
      await mkdir(join(root, "dist"));
      const marker = join(root, "dist", "keep.txt");
      await writeFile(marker, "previous outputs\n");
      const contents =
        kind === "malformed" ? "private invalid receipt bytes" : receiptFor(join(root, "other"));
      await Effect.runPromise(writePrivateReceipt(root, contents));
      const originalTree = listTree(root);
      let spawnCount = 0;
      const processLayer = withProcess(async () => {
        spawnCount++;
        return { exitCode: 1 };
      });
      const npmConfig = async () => parseNpmRegistryConfig("//registry.npmjs.org/:_authToken=fixture");
      const verifyRefusal = <A, E>(result: Effect.Effect<A, E>) =>
        Effect.runPromiseExit(result).then((exit) => {
          if (Exit.isSuccess(exit)) throw new Error("Expected receipt validation to fail");
          expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
            _tag: "FileIoError",
            path: join(root, buildReceiptPath),
            message:
              kind === "malformed"
                ? "The private plugin build receipt is malformed."
                : "The plugin build receipt belongs to another directory.",
            remediation: expect.stringMatching(
              /Leave dist\/ and \.lando-plugin-build\/ intact\..*separate clean checkout/u,
            ),
          });
        });

      await verifyRefusal(pluginBuild({ cwd: root }).pipe(processLayer));
      for (const dryRun of [false, true]) {
        await verifyRefusal(pluginPublish({ cwd: root, dryRun, noTest: true, npmConfig }).pipe(processLayer));
      }
      expect(spawnCount).toBe(0);
      expect(listTree(root)).toEqual(originalTree);
      expect(await readFile(join(root, buildReceiptPath), "utf8")).toBe(contents);
      expect(await readFile(marker, "utf8")).toBe("previous outputs\n");
    },
    20_000,
  );

  test("an interrupted publication can repair the receipt before planning new outputs", async () => {
    await writePlugin(root);
    await Effect.runPromise(writePrivateReceipt(root, "invalid previous receipt"));
    const seed = Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      const batches = makeManagedFileBatches({
        journalRoot: () => join(root, ".lando-plugin-build"),
        privateFileAccess: access,
        backupRetention: "transaction",
        checkpoint: (point, index) =>
          point === "after-mutation" && index === 0 ? Effect.fail("fixture interruption") : Effect.void,
      });
      const result = yield* Effect.result(
        batches.run({
          appRoot: root,
          operations: [
            { kind: "create", path: "dist/index.js", content: "export const ok = true;\n" },
            { kind: "write", path: buildReceiptPath, content: receiptFor(root), secret: true },
          ],
        }),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "checkpoint" } });
      expect(yield* batches.pending(root)).toMatchObject({ state: "committing", action: "recover" });
    });
    await Effect.runPromise(seed.pipe(Effect.provide(PrivateFileAccessService.layer)));
    expect(await readFile(join(root, buildReceiptPath), "utf8")).toBe("invalid previous receipt");

    const result = await Effect.runPromise(
      pluginBuild({ cwd: root }).pipe(withProcess((spawn) => emitPluginBuildOutput(spawn))),
    );

    expect(result.outputs).toEqual(["dist/index.d.ts", "dist/index.js", "dist/package.json"]);
    expect(await readFile(join(root, buildReceiptPath), "utf8")).toContain("index.d.ts");
  }, 30_000);

  test("a blocking post-exec subscriber stops staged artifacts from reaching dist", async () => {
    await writePlugin(root);
    const events: LandoEvent[] = [];
    const service = makeTestEventService(events);
    const blocked = new EventError({ message: "Subscriber failed", remediation: "Check the subscriber." });
    const error = await Effect.runPromise(
      pluginBuild({ cwd: root }).pipe(
        withProcess((spawn) => emitPluginBuildOutput(spawn)),
        Effect.provideService(EventService, {
          ...service,
          publish: (event) =>
            service
              .publish(event)
              .pipe(Effect.andThen(event._tag === "post-bun-self-exec" ? Effect.fail(blocked) : Effect.void)),
        }),
        Effect.flip,
      ),
    );
    expect(error).toMatchObject({ _tag: "EventError" });
    await expect(stat(join(root, "dist", "index.js"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(events.map((event) => event._tag)).toEqual([
      "cli-meta:plugin:build-start",
      "pre-bun-self-exec",
      "post-bun-self-exec",
    ]);
  });

  test("preflight retries once if a complete generation replaces the receipt during its read", async () => {
    await writePlugin(root);
    await Effect.runPromise(writePrivateReceipt(root, "invalid previous receipt"));
    const receipt = join(root, buildReceiptPath);
    const testRead = Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      const batches = makeManagedFileBatches({
        journalRoot: () => join(root, ".lando-plugin-build"),
        privateFileAccess: access,
        backupRetention: "transaction",
      });
      let reads = 0;
      yield* preflightPluginBuildReceipt(root).pipe(
        Effect.provideService(PrivateFileAccessService, {
          ...access,
          verify: async (path, kind) => {
            await access.verify(path, kind);
            if (path !== receipt) return;
            reads++;
            if (reads !== 1) return;
            await Effect.runPromise(
              batches.run({
                appRoot: root,
                operations: [
                  { kind: "write", path: buildReceiptPath, content: receiptFor(root), secret: true },
                ],
              }),
            );
          },
        }),
      );
      expect(reads).toBe(2);
      expect(yield* batches.pending(root)).toBeNull();
    });
    await Effect.runPromise(testRead.pipe(Effect.provide(PrivateFileAccessService.layer)));
    expect(await readFile(receipt, "utf8")).toBe(receiptFor(root));
  }, 20_000);

  test("a receipt that appears during compilation is validated before publishing outputs", async () => {
    await writePlugin(root);
    const result = await Effect.runPromiseExit(
      pluginBuild({ cwd: root }).pipe(
        withProcess(async (spawn) => {
          if (spawn.cmd.includes("tsc"))
            await Effect.runPromise(writePrivateReceipt(root, "invalid receipt"));
          return emitPluginBuildOutput(spawn);
        }),
      ),
    );

    if (Exit.isSuccess(result)) throw new Error("Expected publication to refuse the new receipt");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      _tag: "FileIoError",
      message: "The private plugin build receipt is malformed.",
    });
    expect(await exists(join(root, "dist"))).toBe(false);
    expect(await readFile(join(root, buildReceiptPath), "utf8")).toBe("invalid receipt");
  }, 20_000);

  test("builds into the authoring dist dir and never mutates global state under userDataRoot", async () => {
    await writePlugin(root);
    const dataRoot = join(root, "data");
    const previous = process.env.LANDO_USER_DATA_ROOT;
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    try {
      const result = await Effect.runPromise(
        pluginBuild({
          cwd: root,
          execPath: "/opt/bun",
        }).pipe(withProcess((spawn) => emitPluginBuildOutput(spawn))),
      );
      expect(result.outputs).toContain("dist/index.js");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
      else process.env.LANDO_USER_DATA_ROOT = previous;
    }

    expect(listTree(dataRoot)).toEqual([]);
  });

  test("builds package exports into deterministic dist artifacts with declarations", async () => {
    await writePlugin(root, "@acme/lando-plugin-build-events");
    const events: LandoEvent[] = [];
    const spawns: Array<{ readonly cmd: ReadonlyArray<string>; readonly cwd: string }> = [];

    const result = await Effect.runPromise(
      pluginBuild({
        cwd: root,
        execPath: "/opt/bun",
      }).pipe(
        withProcess(async ({ cmd, cwd }) => {
          spawns.push({ cmd, cwd });
          return emitPluginBuildOutput({ cmd, cwd });
        }),
        Effect.provide(recordingEventLayer(events)),
      ),
    );

    expect(result.pluginName).toBe("@acme/lando-plugin-build-events");
    expect(result.entrypoints).toEqual(["./src/index.ts"]);
    expect(result.outputs).toEqual(["dist/index.d.ts", "dist/index.js", "dist/package.json"]);
    expect(spawns[0]?.cmd).toEqual([
      "/opt/bun",
      "build",
      "./src/index.ts",
      "--outdir",
      expect.stringMatching(/^\.\/\.lando-plugin-build\.stage-[a-z0-9]+$/iu),
      "--root",
      "./src",
      "--target",
      "bun",
      "--format",
      "esm",
      "--splitting",
      "--external",
      "@lando/sdk",
      "--external",
      "@lando/sdk/*",
      "--external",
      "effect",
      "--external",
      "effect/*",
    ]);
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.cmd.slice(0, 4)).toEqual(["/opt/bun", "x", "tsc", "--project"]);
    expect(declarationConfigPath(spawns[1]?.cmd ?? [])).toBe(join(root, spawns[1]?.cmd.at(-1) ?? ""));
    expect(spawns.every((spawn) => spawn.cwd === root)).toBe(true);

    const packageJson = JSON.parse(await readFile(join(root, "dist", "package.json"), "utf8")) as {
      exports?: { "."?: { types?: string; import?: string } };
      landoPlugin?: { entry?: string };
    };
    expect(packageJson.exports?.["."]).toEqual({ types: "./index.d.ts", import: "./index.js" });
    expect(packageJson.landoPlugin?.entry).toBe("./index.js");
    expect(renderPluginBuildResult(result)).toContain("plugin-build: @acme/lando-plugin-build-events");
    expect(events.map((event) => event._tag)).toEqual([
      "cli-meta:plugin:build-start",
      "pre-bun-self-exec",
      "post-bun-self-exec",
      "pre-bun-self-exec",
      "post-bun-self-exec",
      "cli-meta:plugin:build-complete",
    ]);
    expect(await declarationConfigs()).toEqual([]);
  });

  test("builds declarations with the compiler Lando installed when no host toolchain is on PATH", async () => {
    // Given: a Lando-managed project, and a PATH that carries no Bun, Node, or tsc.
    const kit = await loadWorkspaceAuthoringKit();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "@acme/lando-plugin-managed",
          version: "0.0.0",
          type: "module",
          exports: { ".": "./src/index.ts" },
          landoPlugin: {
            name: "@acme/lando-plugin-managed",
            version: "0.0.0",
            api: 4,
            entry: "src/index.ts",
          },
          ...authoringManifestPins(kit.descriptor),
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(join(root, "src", "index.ts"), "export const ok = true;\n");
    // A private HOME and an unreachable proxy make a registry or cache lookup fail loudly.
    const isolatedCache = await mkdtemp(join(tmpdir(), "lando-plugin-build-cache-"));
    const previous = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CACHE: process.env.BUN_INSTALL_CACHE_DIR,
      HTTPS: process.env.HTTPS_PROXY,
    };
    Object.assign(process.env, {
      PATH: "",
      HOME: isolatedCache,
      BUN_INSTALL_CACHE_DIR: join(isolatedCache, "cache"),
      HTTPS_PROXY: "http://127.0.0.1:9",
    });
    try {
      // When
      const result = await Effect.runPromise(
        pluginBuild({ cwd: root }).pipe(Effect.provide(processRunnerLayer)),
      );

      // Then: the declaration step ran the project's own compiler and produced declarations.
      expect(result.exitCode, renderPluginBuildResult(result)).toBe(0);
      expect(result.outputs).toContain("dist/index.d.ts");
    } finally {
      for (const [key, value] of Object.entries({
        PATH: previous.PATH,
        HOME: previous.HOME,
        BUN_INSTALL_CACHE_DIR: previous.CACHE,
        HTTPS_PROXY: previous.HTTPS,
      })) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      await rm(isolatedCache, { recursive: true, force: true });
    }
  }, 120_000);

  test.each([false, true])(
    "removes the declaration config when the declaration build is interrupted (cleanup fails: %p)",
    async (cleanupFails) => {
      await writePlugin(root);
      const declarationStarted = Promise.withResolvers<void>();
      const declarationAborted = Promise.withResolvers<void>();
      const declarationSettled = Promise.withResolvers<{ readonly exitCode: number }>();
      const controller = new AbortController();
      let configPath = "";
      const running = Effect.runPromiseExit(
        pluginBuild({
          cwd: root,
          execPath: "/opt/bun",
        }).pipe(
          withProcess(async ({ cmd, signal }) => {
            if (cmd.includes("build")) return { exitCode: 0 };
            configPath = declarationConfigPath(cmd);
            if (cleanupFails) await replaceConfigWithDirectory(configPath);
            signal?.addEventListener("abort", () => declarationAborted.resolve(), { once: true });
            declarationStarted.resolve();
            return declarationSettled.promise;
          }),
        ),
        { signal: controller.signal },
      );

      try {
        await declarationStarted.promise;
        expect(await exists(configPath)).toBe(true);
        controller.abort();
        await declarationAborted.promise;
        declarationSettled.resolve({ exitCode: 0 });
        const exit = await running;
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) throw new Error("Expected declaration build to be interrupted");
        expect(exit.cause.reasons.some(Cause.isInterruptReason)).toBe(true);
        if (cleanupFails) {
          expect(cleanupReasons(exit.cause)).toHaveLength(1);
          expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({ _tag: "FileIoError" });
          expect(await exists(join(configPath, "marker"))).toBe(true);
        } else {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          expect(await exists(configPath)).toBe(false);
        }
      } finally {
        controller.abort();
        declarationSettled.resolve({ exitCode: 0 });
        await running;
      }
    },
  );

  test("does not create a declaration config when the bundle build fails", async () => {
    await writePlugin(root);
    const spawns: string[][] = [];
    const result = await Effect.runPromise(
      pluginBuild({
        cwd: root,
      }).pipe(
        withProcess(async ({ cmd }) => {
          spawns.push([...cmd]);
          return { exitCode: 7 };
        }),
      ),
    );
    expect(result.exitCode).toBe(7);
    expect(spawns).toHaveLength(1);
    expect(await declarationConfigs()).toEqual([]);
  });

  test("removes the declaration config after a nonzero declaration exit", async () => {
    await writePlugin(root);
    let configPath = "";
    const result = await Effect.runPromise(
      pluginBuild({
        cwd: root,
      }).pipe(
        withProcess(async ({ cmd }) => {
          if (cmd.includes("build")) return { exitCode: 0 };
          configPath = declarationConfigPath(cmd);
          expect(await exists(configPath)).toBe(true);
          return { exitCode: 9 };
        }),
      ),
    );
    expect(result.exitCode).toBe(9);
    expect(await exists(configPath)).toBe(false);
    expect(await declarationConfigs()).toEqual([]);
  });

  test.each([false, true])(
    "removes the declaration config after a tagged declaration spawn failure (cleanup fails: %p)",
    async (cleanupFails) => {
      await writePlugin(root);
      const defect = new Error("declaration spawn failed");
      let configPath = "";
      const exit = await Effect.runPromiseExit(
        pluginBuild({
          cwd: root,
        }).pipe(
          withProcess(async ({ cmd }) => {
            if (cmd.includes("build")) return { exitCode: 0 };
            configPath = declarationConfigPath(cmd);
            if (cleanupFails) await replaceConfigWithDirectory(configPath);
            throw defect;
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) throw new Error("Expected declaration build to fail");
      const error = failureOutcomeFromCause(exit.cause).error;
      expect(error).toBeInstanceOf(ProcessExecError);
      if (error instanceof ProcessExecError) {
        expect(error.cause).toMatchObject({ message: defect.message });
        expect(error.cmd).toBe(process.execPath);
      }
      if (cleanupFails) {
        expect(failureOutcomeFromCause(exit.cause).additionalErrors).toMatchObject([
          { role: "cleanup", error: { _tag: "FileIoError" } },
        ]);
        expect(await exists(join(configPath, "marker"))).toBe(true);
      } else {
        expect(await exists(configPath)).toBe(false);
      }
    },
  );

  test("preserves an authored config at the legacy path", async () => {
    await writePlugin(root);
    const authoredPath = join(root, ".lando-plugin-build.tsconfig.json");
    const authoredContents = '{"authored":true}\n';
    await writeFile(authoredPath, authoredContents);
    const result = await Effect.runPromise(
      pluginBuild({
        cwd: root,
      }).pipe(withProcess((spawn) => emitPluginBuildOutput(spawn))),
    );
    expect(result.exitCode).toBe(0);
    expect(await readFile(authoredPath, "utf8")).toBe(authoredContents);
    expect(await declarationConfigs()).toEqual([]);
  });

  test.each([false, true])(
    "concurrent compilers keep output generations together (contention: %p)",
    async (contend) => {
      await writePlugin(root);
      const firstStarted = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const firstSettled = Promise.withResolvers<{ readonly exitCode: number }>();
      const secondSettled = Promise.withResolvers<{ readonly exitCode: number }>();
      const paths: string[] = [];
      const spawner = {
        spawn: async (spawn: { readonly cmd: readonly string[]; readonly cwd: string }) => {
          const { cmd } = spawn;
          const generation = String(paths.length + 1);
          await emitPluginBuildOutput(spawn, generation);
          if (cmd.includes("build")) return { exitCode: 0 };
          paths.push(declarationConfigPath(cmd));
          if (paths.length === 1) {
            firstStarted.resolve();
            return firstSettled.promise;
          }
          secondStarted.resolve();
          return secondSettled.promise;
        },
      };
      const first = Effect.runPromise(pluginBuild({ cwd: root }).pipe(withProcess(spawner.spawn)));
      let second: Promise<Awaited<typeof first>> | undefined;
      try {
        await firstStarted.promise;
        second = Effect.runPromise(pluginBuild({ cwd: root }).pipe(withProcess(spawner.spawn)));
        await secondStarted.promise;
        expect(paths).toHaveLength(2);
        expect(paths[0]).not.toBe(paths[1]);
        expect(await declarationConfigs()).toHaveLength(2);
        if (contend) {
          firstSettled.resolve({ exitCode: 0 });
          secondSettled.resolve({ exitCode: 0 });
          expect((await Promise.all([first, second])).map((result) => result.exitCode)).toEqual([0, 0]);
          const bundle = await readFile(join(root, "dist/index.js"), "utf8");
          const declarations = await readFile(join(root, "dist/index.d.ts"), "utf8");
          expect(bundle).toMatch(/ok = [12]/u);
          expect(declarations).toContain(bundle.includes("ok = 1") ? "ok = 1" : "ok = 2");
          expect(await declarationConfigs()).toEqual([]);
          return;
        }
        firstSettled.resolve({ exitCode: 0 });
        expect((await first).exitCode).toBe(0);
        expect(await readFile(join(root, "dist/index.js"), "utf8")).toContain("ok = 1");
        expect(await readFile(join(root, "dist/index.d.ts"), "utf8")).toContain("ok = 1");
        expect(await exists(paths[0] ?? "")).toBe(false);
        expect(await exists(paths[1] ?? "")).toBe(true);
        secondSettled.resolve({ exitCode: 0 });
        expect((await second).exitCode).toBe(0);
        expect(await readFile(join(root, "dist/index.js"), "utf8")).toContain("ok = 2");
        expect(await readFile(join(root, "dist/index.d.ts"), "utf8")).toContain("ok = 2");
        expect(await declarationConfigs()).toEqual([]);
      } finally {
        firstSettled.resolve({ exitCode: 0 });
        secondSettled.resolve({ exitCode: 0 });
        await Promise.allSettled([first, ...(second === undefined ? [] : [second])]);
      }
    },
  );

  test.each([0, 7])("reports cleanup failure after declaration exit %d", async (exitCode) => {
    await writePlugin(root);
    let configPath = "";
    const exit = await Effect.runPromiseExit(
      pluginBuild({
        cwd: root,
      }).pipe(
        withProcess(async ({ cmd }) => {
          if (cmd.includes("build")) return { exitCode: 0 };
          configPath = declarationConfigPath(cmd);
          await replaceConfigWithDirectory(configPath);
          return { exitCode };
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isSuccess(exit)) throw new Error("Expected cleanup to fail");
    const failure = failureOutcomeFromCause(exit.cause);
    if (exitCode === 7) {
      expect(failure.error).toMatchObject({ _tag: "LandoCommandError", exitCode: 7 });
      expect(failure.additionalErrors).toHaveLength(1);
      expect(failure.additionalErrors[0]).toMatchObject({ role: "cleanup", error: { _tag: "FileIoError" } });
    } else {
      expect(failure.error).toMatchObject({ _tag: "FileIoError" });
    }
    expect(await exists(join(configPath, "marker"))).toBe(true);
  });

  test("matches dist export paths to declaration output for mixed export roots", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "lib"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "@acme/lando-plugin-build-mixed-roots",
          version: "0.0.0",
          type: "module",
          exports: { ".": "./src/index.ts", "./tools": "./lib/tools.ts" },
          landoPlugin: {
            name: "@acme/lando-plugin-build-mixed-roots",
            version: "0.0.0",
            api: 4,
            entry: "src/index.ts",
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      join(root, "tsconfig.json"),
      `${JSON.stringify({ compilerOptions: { module: "ESNext" }, include: ["src/**/*.ts"] }, null, 2)}\n`,
    );
    await writeFile(join(root, "src", "index.ts"), "export const ok = true;\n");
    await writeFile(join(root, "lib", "tools.ts"), "export const tool = true;\n");
    let declarationConfig: unknown;

    const result = await Effect.runPromise(
      pluginBuild({
        cwd: root,
        execPath: "/opt/bun",
      }).pipe(
        withProcess(async ({ cmd, cwd }) => {
          if (cmd.includes("build")) {
            const output = bundleOutput(cmd, cwd);
            await mkdir(join(output, "src"), { recursive: true });
            await mkdir(join(output, "lib"), { recursive: true });
            await writeFile(join(output, "src", "index.js"), "export const ok = true;\n");
            await writeFile(join(output, "lib", "tools.js"), "export const tool = true;\n");
          }
          if (cmd.includes("tsc")) {
            declarationConfig = JSON.parse(await readFile(declarationConfigPath(cmd), "utf8")) as unknown;
            const output = await declarationOutput(cmd, cwd);
            await writeFile(join(output, "src", "index.d.ts"), "export declare const ok: true;\n");
            await writeFile(join(output, "lib", "tools.d.ts"), "export declare const tool: true;\n");
          }
          return { exitCode: 0 };
        }),
      ),
    );

    expect(result.outputs).toEqual([
      "dist/lib/tools.d.ts",
      "dist/lib/tools.js",
      "dist/package.json",
      "dist/src/index.d.ts",
      "dist/src/index.js",
    ]);
    expect(declarationConfig).toEqual({
      extends: "./tsconfig.json",
      compilerOptions: {
        composite: false,
        incremental: false,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: expect.stringMatching(/^\.\/\.lando-plugin-build\.stage-[a-z0-9]+$/iu),
        declarationDir: expect.stringMatching(/^\.\/\.lando-plugin-build\.stage-[a-z0-9]+$/iu),
        outFile: null,
        rootDir: ".",
        noEmit: false,
      },
      include: ["./src/index.ts", "./lib/tools.ts"],
    });
    const packageJson = JSON.parse(await readFile(join(root, "dist", "package.json"), "utf8")) as {
      exports?: Record<string, { types?: string; import?: string }>;
      landoPlugin?: { entry?: string };
      types?: string;
    };
    expect(packageJson.exports?.["."]).toEqual({ types: "./src/index.d.ts", import: "./src/index.js" });
    expect(packageJson.exports?.["./tools"]).toEqual({
      types: "./lib/tools.d.ts",
      import: "./lib/tools.js",
    });
    expect(packageJson.types).toBe("./src/index.d.ts");
    expect(packageJson.landoPlugin?.entry).toBe("./src/index.js");
    expect(await declarationConfigs()).toEqual([]);
  });

  test("refuses source trees polluted by dist output before spawning", async () => {
    await writePlugin(root);
    await mkdir(join(root, "src", "dist"), { recursive: true });
    await writeFile(join(root, "src", "dist", "stale.js"), "export {};\n");
    const spawns: Array<ReadonlyArray<string>> = [];

    const exit = await Effect.runPromiseExit(
      pluginBuild({
        cwd: root,
      }).pipe(
        withProcess(async ({ cmd }) => {
          spawns.push(cmd);
          return { exitCode: 0 };
        }),
      ),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Success") throw new Error("Expected pluginBuild to fail");
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "PluginBuildMixedTreeError",
      path: join(root, "src", "dist"),
    });
    expect(spawns).toEqual([]);
    expect(await exists(join(root, "dist", "package.json"))).toBe(false);
  });

  test("refuses dist entrypoints mixed with non-src source trees", async () => {
    await mkdir(join(root, "lib"), { recursive: true });
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "@acme/lando-plugin-build-lib-mixed-tree",
          version: "0.0.0",
          type: "module",
          exports: { ".": "./lib/index.ts", "./built": "./dist/built.js" },
          landoPlugin: {
            name: "@acme/lando-plugin-build-lib-mixed-tree",
            version: "0.0.0",
            api: 4,
            entry: "lib/index.ts",
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(join(root, "lib", "index.ts"), "export const ok = true;\n");
    await writeFile(join(root, "dist", "built.js"), "export const built = true;\n");
    const spawns: Array<ReadonlyArray<string>> = [];

    const exit = await Effect.runPromiseExit(
      pluginBuild({
        cwd: root,
      }).pipe(
        withProcess(async ({ cmd }) => {
          spawns.push(cmd);
          return { exitCode: 0 };
        }),
      ),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Success") throw new Error("Expected pluginBuild to fail");
    expect(JSON.stringify(exit.cause)).toContain("PluginBuildMixedTreeError");
    expect(JSON.stringify(exit.cause)).toContain("package.json#exports mixes source and dist entrypoints");
    expect(spawns).toEqual([]);
  });
});

test.each(["build", "test", "publish"] as const)(
  "plugin %s start ignores subscriber errors but stops on cancellation",
  async (command) => {
    const event = { _tag: `cli-meta:plugin:${command}-start` };
    const blocked = new EventError({
      event: event._tag,
      message: "Fixture observer failed.",
      remediation: "Inspect the fixture observer.",
    });
    const observe = (publish: Effect.Effect<void, EventError>) =>
      publishOptionalEvent(event).pipe(
        Effect.provideService(EventService, { ...makeTestEventService([]), publish: () => publish }),
      );
    await Effect.runPromise(observe(Effect.fail(blocked)));
    const cancellation = Cause.interrupt(1);
    const subscriber = Cause.fail(blocked);
    for (const cause of [
      cancellation,
      Cause.combine(cancellation, subscriber),
      Cause.combine(subscriber, cancellation),
    ]) {
      const stopped = await Effect.runPromiseExit(observe(Effect.failCause(cause)));
      expect(Exit.isFailure(stopped) && Cause.hasInterrupts(stopped.cause)).toBe(true);
    }

    let started = false;
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const worker = yield* Effect.forkChild(
          observe(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))).pipe(
            Effect.andThen(
              Effect.sync(() => {
                started = true;
              }),
            ),
          ),
        );
        yield* Deferred.await(ready);
        yield* Fiber.interrupt(worker);
        return yield* Fiber.await(worker);
      }).pipe(Effect.timeout("2 seconds")),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(started).toBe(false);
  },
);
