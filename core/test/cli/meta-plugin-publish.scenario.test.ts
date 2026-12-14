import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Exit, Layer, Queue, Stream } from "effect";
import { pluginBuild } from "../../src/cli/commands/plugin-build";
import { withPluginArtifact } from "../../src/cli/commands/plugin-build-output";
import {
  entriesFromExports,
  readPackageJson,
  writeArtifactPackageJson,
} from "../../src/cli/commands/plugin-build-package";
import {
  type PluginPublishOptions,
  pluginPublish as publish,
  renderPluginPublishResult,
} from "../../src/cli/commands/plugin-publish.ts";
import { parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config";
import { withProcess } from "../_support/process-runner.ts";
import { withEnvVar } from "../_support/temp-cwd";
import { listTree } from "./_util/fs-tree.ts";
import { bundleOutput, emitPluginBuildOutput } from "./_util/plugin-build-emit";

let root: string;
const pluginPublish = (options: PluginPublishOptions = {}) =>
  publish({
    npmConfig: async () => parseNpmRegistryConfig(""),
    ...options,
  });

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

interface Spawn {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

const writePlugin = async (dir: string, name = "@acme/lando-plugin-publish") => {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name,
        version: "1.2.3",
        type: "module",
        exports: { ".": "./src/index.ts" },
        landoPlugin: { name, version: "1.2.3", api: 4, entry: "src/index.ts" },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(dir, "src", "index.ts"), "export const ok = true;\n");
};

const writeFreshDist = async (dir: string) => {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "dist", "index.js"), "export const ok = true;\n");
  await writeFile(join(dir, "dist", "index.d.ts"), "export declare const ok = true;\n");
  await writeFile(
    join(dir, "dist", "package.json"),
    `${JSON.stringify({ name: "@acme/lando-plugin-publish", version: "1.2.3" }, null, 2)}\n`,
  );
  const future = new Date(Date.now() + 60_000);
  for (const file of ["index.js", "index.d.ts", "package.json"])
    await utimes(join(dir, "dist", file), future, future);
};

const writeManagedDist = async (dir: string) => {
  const build = await Effect.runPromise(
    pluginBuild({ cwd: dir }).pipe(withProcess((spawn) => emitPluginBuildOutput(spawn))),
  );
  expect(build.exitCode).toBe(0);
  const future = new Date(Date.now() + 60_000);
  for (const file of ["index.js", "index.d.ts", "package.json"])
    await utimes(join(dir, "dist", file), future, future);
};

const buildingProcess = (spawns: Spawn[]) =>
  withProcess(
    async ({
      cmd,
      cwd,
      env,
    }: {
      readonly cmd: ReadonlyArray<string>;
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
    }) => {
      spawns.push({ cmd, cwd, env });
      return emitPluginBuildOutput({ cmd, cwd });
    },
  );

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-plugin-publish-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("meta:plugin:publish command", () => {
  test("loads the npm user config when no config loader is injected", async () => {
    // Given
    await writePlugin(root);
    await writeFreshDist(root);
    const configPath = join(root, ".npmrc");
    await writeFile(configPath, "@acme:registry=https://user-config.test/\n");

    // When
    const result = await withEnvVar("NPM_CONFIG_USERCONFIG", configPath, () =>
      Effect.runPromise(publish({ cwd: root, dryRun: true, noTest: true }).pipe(buildingProcess([]))),
    );

    // Then
    expect(result.registry).toBe("https://user-config.test/");
    expect(result.published).toBe(false);
  });

  test.each([undefined, "https://override.test/"])(
    "resolves npm scope registry and token with caller override %s",
    async (override) => {
      await writePlugin(root);
      await writeFreshDist(root);
      const spawns: Spawn[] = [];
      const events: LandoEvent[] = [];
      const token = "literal-publish-token-not-in-env-1489";
      const result = await Effect.runPromise(
        pluginPublish({
          cwd: root,
          noTest: true,
          ...(override === undefined ? {} : { registry: override }),
          npmConfig: async () =>
            parseNpmRegistryConfig(
              `@acme:registry=https://scope.test/path/\nregistry=https://fallback.test/\n//scope.test/path/:_authToken=${token}\n//override.test/:_authToken=${token}`,
            ),
        }).pipe(buildingProcess(spawns), Effect.provide(recordingEventLayer(events))),
      );
      expect(result.registry).toBe(override ?? "https://scope.test/path/");
      expect(spawns[0]?.env.BUN_CONFIG_TOKEN).toBe(token);
      expect(JSON.stringify(spawns[0]?.cmd)).not.toContain(token);
      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(events)).not.toContain(token);
    },
  );

  test("dry-run never writes under userDataRoot (writes only the authoring dist tree)", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const dataRoot = join(root, "isolated-data");

    await withEnvVar("LANDO_USER_DATA_ROOT", dataRoot, () =>
      Effect.runPromise(
        pluginPublish({
          cwd: root,
          dryRun: true,
          noTest: true,
        }).pipe(buildingProcess([])),
      ),
    );

    expect(listTree(dataRoot)).toEqual([]);
  });

  test("missing npm auth writes nothing under userDataRoot", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const dataRoot = join(root, "isolated-data");

    const exit = await withEnvVar("LANDO_USER_DATA_ROOT", dataRoot, () =>
      Effect.runPromiseExit(
        pluginPublish({
          cwd: root,
          noTest: true,
        }).pipe(buildingProcess([])),
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(listTree(dataRoot)).toEqual([]);
  });

  test("dry-run prints package contents, registry, tag, validation and skips network publish", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const events: LandoEvent[] = [];
    const spawns: Spawn[] = [];

    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        execPath: "/opt/bun",
        dryRun: true,
        noTest: true,
      }).pipe(buildingProcess(spawns), Effect.provide(recordingEventLayer(events))),
    );

    expect(result.pluginName).toBe("@acme/lando-plugin-publish");
    expect(result.dryRun).toBe(true);
    expect(result.published).toBe(false);
    expect(result.rebuilt).toBe(false);
    expect(result.tested).toBe(false);
    expect(result.tag).toBe("latest");
    expect(result.registry).toBe("https://registry.npmjs.org/");
    expect(result.packageContents).toEqual(["dist/index.d.ts", "dist/index.js", "dist/package.json"]);
    expect(result.exitCode).toBe(0);
    expect(spawns).toEqual([]);
    expect(events.map((event) => event._tag)).toEqual([
      "cli-meta:plugin:publish-start",
      "cli-meta:plugin:publish-complete",
    ]);

    const rendered = renderPluginPublishResult(result);
    expect(rendered).toContain("plugin-publish: @acme/lando-plugin-publish");
    expect(rendered).toContain("registry: https://registry.npmjs.org/");
    expect(rendered).toContain("tag: latest");
    expect(rendered).toContain("dist/index.js");
    expect(rendered).toContain("dry-run");
  });

  test("dry-run does not require auth", async () => {
    await writePlugin(root);
    await writeFreshDist(root);

    const before = listTree(root);
    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        dryRun: true,
        noTest: true,
      }).pipe(buildingProcess([])),
    );

    expect(result.published).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(listTree(root)).toEqual(before);
  });

  test("rebuilds stale artifacts and retests before publishing", async () => {
    await writePlugin(root);
    await writeManagedDist(root);
    const future = new Date(Date.now() + 120_000);
    await utimes(join(root, "src", "index.ts"), future, future);
    const events: LandoEvent[] = [];
    const spawns: Spawn[] = [];

    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        execPath: "/opt/bun",
        npmConfig: async () => parseNpmRegistryConfig("//registry.npmjs.org/:_authToken=secret-token"),
      }).pipe(buildingProcess(spawns), Effect.provide(recordingEventLayer(events))),
    );

    expect(result.rebuilt).toBe(true);
    expect(result.tested).toBe(true);
    expect(result.published).toBe(true);
    expect(result.exitCode).toBe(0);
    const verbs = spawns.map((spawn) => spawn.cmd[1]);
    expect(verbs).toContain("build");
    expect(verbs).toContain("test");
    expect(verbs).toContain("publish");
    const publishSpawn = spawns.find((spawn) => spawn.cmd[1] === "publish");
    expect(publishSpawn?.cmd).toEqual([
      "/opt/bun",
      "publish",
      expect.stringMatching(/^--config=.+/u),
      "--tag",
      "latest",
      "--registry",
      "https://registry.npmjs.org/",
    ]);
    expect(publishSpawn?.cwd).toBe(join(root, "dist"));
    expect(publishSpawn?.env.BUN_CONFIG_TOKEN).toBe("secret-token");
    expect(events.map((event) => event._tag)).toContain("cli-meta:plugin:publish-start");
    expect(events.map((event) => event._tag)).toContain("cli-meta:plugin:publish-complete");
  });

  test("rebuilds when package.json is newer than the built package marker", async () => {
    await writePlugin(root);
    await writeManagedDist(root);
    const future = new Date(Date.now() + 120_000);
    await utimes(join(root, "package.json"), future, future);
    const spawns: Spawn[] = [];

    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        execPath: "/opt/bun",
        noTest: true,
        npmConfig: async () => parseNpmRegistryConfig("//registry.npmjs.org/:_authToken=secret-token"),
      }).pipe(buildingProcess(spawns)),
    );

    expect(result.rebuilt).toBe(true);
    expect(spawns.map((spawn) => spawn.cmd[1])).toContain("build");
    expect(spawns.map((spawn) => spawn.cmd[1])).toContain("publish");
  });

  test("uses the receipt from a successful rebuild that didn't change the output bytes", async () => {
    await writePlugin(root);
    await writeManagedDist(root);
    const packageOutput = join(root, "dist", "package.json");
    const past = new Date("2020-01-01T00:00:00Z");
    await utimes(packageOutput, past, past);
    const before = await stat(packageOutput);
    await Effect.runPromise(
      pluginBuild({ cwd: root }).pipe(withProcess((spawn) => emitPluginBuildOutput(spawn))),
    );
    expect((await stat(packageOutput)).mtimeMs).toBe(before.mtimeMs);

    const spawns: Spawn[] = [];
    const result = await Effect.runPromise(
      pluginPublish({ cwd: root, dryRun: true, noTest: true }).pipe(buildingProcess(spawns)),
    );

    expect(result.rebuilt).toBe(false);
    expect(result.packageContents).toEqual(["dist/index.d.ts", "dist/index.js", "dist/package.json"]);
    expect(spawns).toEqual([]);
  });

  test("the read-only artifact inventory retries when the first managed generation commits mid-read", async () => {
    await writePlugin(root);
    const dist = join(root, "dist");
    await mkdir(dist);
    const pkg = await readPackageJson(root);
    await writeArtifactPackageJson(dist, pkg, entriesFromExports(root, pkg.exports));
    await writeFile(join(dist, "index.js"), "export const ok = true;\n");
    await writeFile(join(dist, "index.d.ts"), "export declare const ok = true;\n");
    expect(await readdir(root)).not.toContain(".lando-plugin-build");
    expect(await readdir(root)).not.toContain(".lando-plugin-build.lck");
    const initial = ["index.d.ts", "index.js", "package.json"];
    const complete = ["index.d.ts", "index.js", "package.json", "split-chunk.js"];
    const observations: Array<{ before: string[]; after: string[] }> = [];

    const result = await Effect.runPromise(
      withPluginArtifact(root, true, (directory) =>
        Effect.gen(function* () {
          const readDist = () => Effect.promise(async () => (await readdir(join(directory, "dist"))).sort());
          const before = yield* readDist();
          if (observations.length === 0) {
            yield* pluginBuild({ cwd: root }).pipe(
              withProcess(async (spawn) => {
                if (spawn.cmd.includes("build"))
                  await writeFile(join(bundleOutput(spawn.cmd, spawn.cwd), "split-chunk.js"), "export {};\n");
                return emitPluginBuildOutput(spawn);
              }),
            );
          }
          const after = yield* readDist();
          const observed = { before, after };
          observations.push(observed);
          return observed;
        }),
      ),
    );

    expect(observations).toEqual([
      { before: initial, after: complete },
      { before: complete, after: complete },
    ]);
    expect(result).toEqual({ before: complete, after: complete });
  }, 20_000);

  test("an interrupted first build blocks dry-run before it can compile or recover", async () => {
    await writePlugin(root);
    const localState = join(root, ".lando-plugin-build");
    await mkdir(localState, { mode: 0o700 });
    const prepareInterrupted = Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      if (process.platform === "win32") yield* Effect.promise(() => access.enforce(localState, "directory"));
      const batches = makeManagedFileBatches({
        journalRoot: () => localState,
        privateFileAccess: access,
        backupRetention: "transaction",
        checkpoint: (point, index) =>
          point === "after-mutation" && index === 0 ? Effect.fail("fixture interruption") : Effect.void,
      });
      const failure = yield* Effect.result(
        batches.run({
          appRoot: root,
          operations: [
            { kind: "create", path: "dist/index.js", content: "partly published\n" },
            { kind: "create", path: "dist/package.json", content: "{}\n" },
          ],
        }),
      );
      expect(failure).toMatchObject({ _tag: "Failure", failure: { reason: "checkpoint" } });
      return yield* batches.pending(root);
    });
    expect(
      await Effect.runPromise(prepareInterrupted.pipe(Effect.provide(PrivateFileAccessService.layer))),
    ).toMatchObject({ state: "committing", action: "recover" });
    const before = listTree(root);
    const spawns: Spawn[] = [];

    const result = await Effect.runPromiseExit(
      pluginPublish({ cwd: root, dryRun: true, noTest: true }).pipe(buildingProcess(spawns)),
    );

    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isSuccess(result)) throw new Error("A pending transaction must block dry-run");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      message: expect.stringMatching(/unfinished build/u),
    });
    expect(spawns).toEqual([]);
    expect(listTree(root)).toEqual(before);
    expect(await readdir(join(root, "dist"))).toEqual(["index.js"]);
    expect(await readFile(join(root, "dist", "index.js"), "utf8")).toBe("partly published\n");
  }, 20_000);

  test("dry-run refuses an edited output from the last managed generation", async () => {
    await writePlugin(root);
    await writeManagedDist(root);
    const edited = join(root, "dist", "index.js");
    await writeFile(edited, "author's edit\n");
    const spawns: Spawn[] = [];

    const result = await Effect.runPromiseExit(
      pluginPublish({ cwd: root, dryRun: true, noTest: true }).pipe(buildingProcess(spawns)),
    );

    if (Exit.isSuccess(result)) throw new Error("An edited managed output must block publishing");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      path: "dist/index.js",
      message: expect.stringMatching(/changed after the last build/u),
    });
    expect(spawns).toEqual([]);
    expect(await readFile(edited, "utf8")).toBe("author's edit\n");
  });

  test("the real publish path holds the build lock while its inert npm reader uses dist", async () => {
    await writePlugin(root);
    await writeManagedDist(root);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const compiled = Promise.withResolvers<void>();
    const dist = join(root, "dist");
    const readPair = (dir: string) =>
      Promise.all([readFile(join(dir, "index.js"), "utf8"), readFile(join(dir, "index.d.ts"), "utf8")]);
    const npm = Effect.runPromise(
      pluginPublish({
        cwd: root,
        noTest: true,
        npmConfig: async () => parseNpmRegistryConfig("//registry.npmjs.org/:_authToken=mock-token"),
      }).pipe(
        withProcess(async ({ cmd, cwd }) => {
          expect(cmd[1]).toBe("publish");
          expect(cwd).toBe(dist);
          const before = await readPair(cwd);
          started.resolve();
          await release.promise;
          expect(await readPair(cwd)).toEqual(before);
          expect(before.every((file) => file.includes("ok = true"))).toBe(true);
          return { exitCode: 0 };
        }),
      ),
    );
    let builder: Promise<unknown> | undefined;
    try {
      await Promise.race([started.promise, npm]);
      const lockProbe = await Effect.runPromise(
        Effect.gen(function* () {
          const access = yield* PrivateFileAccessService;
          return yield* Effect.result(
            Effect.scoped(
              acquireAdvisoryLockAt(join(root, ".lando-plugin-build.lck"), "test contender", {
                privateFileAccess: access,
                timeoutMs: 25,
              }),
            ),
          );
        }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(lockProbe).toMatchObject({ _tag: "Failure", failure: { lockFailure: "timeout" } });
      builder = Effect.runPromise(
        pluginBuild({ cwd: root }).pipe(
          withProcess(async (spawn) => {
            const result = await emitPluginBuildOutput(spawn, "false");
            if (spawn.cmd.includes("tsc")) compiled.resolve();
            return result;
          }),
        ),
      );
      await Promise.race([compiled.promise, builder]);
      expect((await readPair(dist)).every((file) => file.includes("ok = true"))).toBe(true);
      release.resolve();
      expect((await npm).published).toBe(true);
      expect(await builder).toMatchObject({ exitCode: 0 });
      expect((await readPair(dist)).every((file) => file.includes("ok = false"))).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([npm, ...(builder === undefined ? [] : [builder])]);
    }
  }, 20_000);

  test("--no-test skips the retest spawn", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const spawns: Spawn[] = [];

    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        execPath: "/opt/bun",
        noTest: true,
        npmConfig: async () => parseNpmRegistryConfig("//registry.npmjs.org/:_authToken=t"),
      }).pipe(buildingProcess(spawns)),
    );

    expect(result.tested).toBe(false);
    expect(spawns.map((spawn) => spawn.cmd[1])).not.toContain("test");
    expect(spawns.map((spawn) => spawn.cmd[1])).toContain("publish");
    expect(result.published).toBe(true);
  });

  test("forwards the resolved publishConfig registry and matching auth token to bun publish", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "@acme/lando-plugin-publish",
          version: "1.2.3",
          type: "module",
          exports: { ".": "./src/index.ts" },
          publishConfig: { registry: "https://npm.acme.test/" },
          landoPlugin: {
            name: "@acme/lando-plugin-publish",
            version: "1.2.3",
            api: 4,
            entry: "src/index.ts",
          },
        },
        null,
        2,
      )}\n`,
    );
    const spawns: Spawn[] = [];

    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        execPath: "/opt/bun",
        noTest: true,
        npmConfig: async () =>
          parseNpmRegistryConfig(
            "@acme:registry=https://fallback.test/\n//npm.acme.test/:_authToken=acme-token",
          ),
      }).pipe(buildingProcess(spawns)),
    );

    const publishSpawn = spawns.find((spawn) => spawn.cmd[1] === "publish");
    expect(result.registry).toBe("https://npm.acme.test/");
    expect(publishSpawn?.cmd).toEqual([
      "/opt/bun",
      "publish",
      expect.stringMatching(/^--config=.+/u),
      "--tag",
      "latest",
      "--registry",
      "https://npm.acme.test/",
    ]);
    expect(publishSpawn?.env.BUN_CONFIG_TOKEN).toBe("acme-token");
  });

  test("missing auth produces a tagged remediation and never publishes", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const events: LandoEvent[] = [];
    const spawns: Spawn[] = [];

    const exit = await Effect.runPromiseExit(
      pluginPublish({
        cwd: root,
        noTest: true,
      }).pipe(buildingProcess(spawns), Effect.provide(recordingEventLayer(events))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Success") throw new Error("Expected pluginPublish to fail without auth");
    expect(JSON.stringify(exit.cause)).toContain("PluginPublishAuthError");
    expect(JSON.stringify(exit.cause)).toContain(":_authToken to ${NPM_TOKEN}");
    expect(spawns.map((spawn) => spawn.cmd[1])).not.toContain("publish");
    expect(events.map((event) => event._tag)).toEqual([
      "cli-meta:plugin:publish-start",
      "cli-meta:plugin:publish-complete",
    ]);
    expect(events.at(-1)).toMatchObject({ published: false, exitCode: 1 });
  });

  test("rejects an invalid registry before publishing", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const events: LandoEvent[] = [];
    const spawns: Spawn[] = [];

    const exit = await Effect.runPromiseExit(
      pluginPublish({
        cwd: root,
        noTest: true,
        registry: "not-a-url",
        npmConfig: async () => parseNpmRegistryConfig(""),
      }).pipe(buildingProcess(spawns), Effect.provide(recordingEventLayer(events))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Success") throw new Error("Expected pluginPublish to fail on invalid registry");
    expect(JSON.stringify(exit.cause)).toContain("PluginPublishValidationError");
    expect(spawns.map((spawn) => spawn.cmd[1])).not.toContain("publish");
    expect(events.map((event) => event._tag)).toEqual([
      "cli-meta:plugin:publish-start",
      "cli-meta:plugin:publish-complete",
    ]);
    expect(events.at(-1)).toMatchObject({ published: false, exitCode: 1 });
  });

  test("rejects an empty tag before publishing", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    const spawns: Spawn[] = [];

    const exit = await Effect.runPromiseExit(
      pluginPublish({
        cwd: root,
        noTest: true,
        tag: "  ",
        npmConfig: async () => parseNpmRegistryConfig("//registry.npmjs.org/:_authToken=t"),
      }).pipe(buildingProcess(spawns)),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Success") throw new Error("Expected pluginPublish to fail on empty tag");
    expect(JSON.stringify(exit.cause)).toContain("PluginPublishValidationError");
    expect(spawns.map((spawn) => spawn.cmd[1])).not.toContain("publish");
  });

  test("resolves the registry from package.json publishConfig when not overridden", async () => {
    await writePlugin(root);
    await writeFreshDist(root);
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "@acme/lando-plugin-publish",
          version: "1.2.3",
          type: "module",
          exports: { ".": "./src/index.ts" },
          publishConfig: { registry: "https://npm.acme.test/" },
          landoPlugin: {
            name: "@acme/lando-plugin-publish",
            version: "1.2.3",
            api: 4,
            entry: "src/index.ts",
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = await Effect.runPromise(
      pluginPublish({
        cwd: root,
        dryRun: true,
        noTest: true,
      }).pipe(buildingProcess([])),
    );

    expect(result.registry).toBe("https://npm.acme.test/");
  });
});
