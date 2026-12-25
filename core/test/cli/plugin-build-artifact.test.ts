import { expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadInstalledPlugin } from "@lando/engine/plugins/installed-plugin-loader";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { importAuthorModule } from "@lando/landofile/author-modules";
import { PluginLoadError } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { pluginBuild } from "../../src/cli/commands/plugin-build.ts";
import { entriesFromExports } from "../../src/cli/commands/plugin-build-package.ts";
import { pluginPublish } from "../../src/cli/commands/plugin-publish";
import { parseNpmRegistryConfig } from "../../src/recipes/npm-registry-config";

test("normalizes a plugin export under an ordinary dot-prefixed source directory", () => {
  expect(entriesFromExports(resolve("plugin"), { ".": "./..src/index.ts" })).toEqual([
    { key: ".", source: "./..src/index.ts", js: "./index.js", dts: "./index.d.ts" },
  ]);
});

const temporaryDeclarationArtifacts = async (source: string): Promise<ReadonlyArray<string>> =>
  (await readdir(source)).filter((name) =>
    /^\.lando-plugin-build\.[0-9a-f-]+\.tsconfig\.(?:json|tsbuildinfo)$/u.test(name),
  );

const writeIncrementalPlugin = async (source: string, tsBuildInfoFile?: string) => {
  await mkdir(join(source, "src"), { recursive: true });
  await symlink(resolve(import.meta.dir, "../../../node_modules"), join(source, "node_modules"), "junction");
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      name: "incremental-artifact-fixture",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./src/index.ts" },
      landoPlugin: {
        name: "incremental-artifact-fixture",
        version: "1.0.0",
        api: 4,
        entry: "./src/index.ts",
      },
    }),
  );
  const tsconfig = `${JSON.stringify({
    compilerOptions: {
      incremental: true,
      ...(tsBuildInfoFile === undefined ? {} : { tsBuildInfoFile }),
      strict: true,
      skipLibCheck: true,
      module: "ESNext",
      target: "ESNext",
      moduleResolution: "bundler",
    },
    include: ["src/**/*.ts"],
  })}\n`;
  await writeFile(join(source, "tsconfig.json"), tsconfig);
  await writeFile(join(source, "src/index.ts"), "export const value = 1;\n");
  return tsconfig;
};

test("repeated real builds leave no per-invocation config or build-info files", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-incremental-"));
  const source = join(root, "author");
  try {
    const tsconfig = await writeIncrementalPlugin(source);
    for (let iteration = 0; iteration < 2; iteration++) {
      expect(
        (await Effect.runPromise(pluginBuild({ cwd: source }).pipe(Effect.provide(BunProcessRunner.layer))))
          .exitCode,
      ).toBe(0);
      expect(await temporaryDeclarationArtifacts(source)).toEqual([]);
      if (iteration === 0) await writeFile(join(source, "src/index.ts"), "export const value = 2;\n");
    }
    expect(await readFile(join(source, "dist/index.d.ts"), "utf8")).toContain("value = 2");
    expect(await readFile(join(source, "tsconfig.json"), "utf8")).toBe(tsconfig);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test("overlapping real declaration builds leave no per-invocation build-info files", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-incremental-concurrent-"));
  const source = join(root, "author");
  const bothReady = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let declarationsStarted = 0;
  try {
    const tsconfig = await writeIncrementalPlugin(source);
    const host = await Effect.runPromise(ProcessRunner.pipe(Effect.provide(BunProcessRunner.layer)));
    const runner = ProcessRunner.of({
      ...host,
      run: (options) =>
        Effect.gen(function* () {
          if (options.args.includes("tsc")) {
            declarationsStarted++;
            if (declarationsStarted === 2) bothReady.resolve();
            yield* Effect.promise(() => release.promise);
          }
          return yield* host.run(options);
        }),
    });
    const first = Effect.runPromise(
      pluginBuild({ cwd: source }).pipe(Effect.provideService(ProcessRunner, runner)),
    );
    const second = Effect.runPromise(
      pluginBuild({ cwd: source }).pipe(Effect.provideService(ProcessRunner, runner)),
    );
    const deadline = setTimeout(() => {
      release.resolve();
      bothReady.reject(new Error("Both declaration builds did not become ready"));
    }, 20_000);
    try {
      await bothReady.promise;
      expect(declarationsStarted).toBe(2);
      expect(
        (await temporaryDeclarationArtifacts(source)).filter((name) => name.endsWith(".json")),
      ).toHaveLength(2);
      release.resolve();
      expect((await Promise.all([first, second])).map((result) => result.exitCode)).toEqual([0, 0]);
      expect(await temporaryDeclarationArtifacts(source)).toEqual([]);
      expect(await readFile(join(source, "tsconfig.json"), "utf8")).toBe(tsconfig);
    } finally {
      clearTimeout(deadline);
      release.resolve();
      await Promise.allSettled([first, second]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test("real declaration build preserves an authored tsBuildInfoFile", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-incremental-authored-"));
  const source = join(root, "author");
  try {
    const tsconfig = await writeIncrementalPlugin(source, "./author.tsbuildinfo");
    const authoredPath = join(source, "author.tsbuildinfo");
    const authoredBytes = "author-owned build info\n";
    await writeFile(authoredPath, authoredBytes);
    expect(
      (await Effect.runPromise(pluginBuild({ cwd: source }).pipe(Effect.provide(BunProcessRunner.layer))))
        .exitCode,
    ).toBe(0);
    expect(await readFile(authoredPath, "utf8")).toBe(authoredBytes);
    expect(await temporaryDeclarationArtifacts(source)).toEqual([]);
    expect(await readFile(join(source, "tsconfig.json"), "utf8")).toBe(tsconfig);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

const buildAuthor = (cwd: string) => pluginBuild({ cwd }).pipe(Effect.provide(BunProcessRunner.layer));

test("an edited former output blocks build and publish until moved out of dist", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-ownership-"));
  const dist = join(root, "dist");
  try {
    const authoredInfo = "author-owned TypeScript state\n";
    await writeIncrementalPlugin(root, "./author.tsbuildinfo");
    await writeFile(join(root, "author.tsbuildinfo"), authoredInfo);
    const configPath = join(root, "tsconfig.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    config.compilerOptions.declarationDir = "./authored-declarations";
    config.compilerOptions.declarationMap = true;
    await writeFile(configPath, JSON.stringify(config));
    const manifestPath = join(root, "package.json");
    const originalManifest = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(originalManifest) as { exports: Record<string, string> };
    manifest.exports["./legacy"] = "./src/legacy.ts";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(root, "src/legacy.ts"), "export const legacy = true;\n");
    const first = await Effect.runPromise(buildAuthor(root));
    expect(first.exitCode).toBe(0);
    expect(first.outputs).toEqual(
      expect.arrayContaining(["dist/legacy.js", "dist/legacy.d.ts", "dist/legacy.d.ts.map"]),
    );
    await mkdir(join(root, "authored-declarations"));
    await writeFile(join(root, "authored-declarations/note.txt"), "keep\n");
    await writeFile(join(dist, "notes.txt"), "user file\n");
    const edited = "edited declaration map\n";
    const editedPath = join(dist, "legacy.d.ts.map");
    const receiptPath = join(root, ".lando-plugin-build/outputs.json");
    const artifactPackage = join(dist, "package.json");
    const firstReceipt = await readFile(receiptPath);
    const firstPackage = await readFile(artifactPackage);
    await writeFile(editedPath, edited);
    await rm(join(root, "src/legacy.ts"));
    await writeFile(manifestPath, originalManifest);
    const future = new Date(Date.now() + 10_000);
    await utimes(manifestPath, future, future);

    const refusedBuild = await Effect.runPromiseExit(buildAuthor(root));
    const refusedPublish = await Effect.runPromiseExit(
      pluginPublish({
        cwd: root,
        dryRun: true,
        noTest: true,
        npmConfig: async () => parseNpmRegistryConfig(""),
      }).pipe(Effect.provide(BunProcessRunner.layer)),
    );
    for (const result of [refusedBuild, refusedPublish]) {
      if (result._tag === "Success") throw new Error("The edited former output must block the build");
      expect(JSON.stringify(result.cause)).toContain("dist/legacy.d.ts.map");
      expect(JSON.stringify(result.cause)).toContain("Move the conflicting files aside");
    }
    expect(await readFile(receiptPath)).toEqual(firstReceipt);
    expect(await readFile(artifactPackage)).toEqual(firstPackage);
    expect(await readFile(editedPath, "utf8")).toBe(edited);
    expect(await readFile(join(dist, "legacy.js"), "utf8")).toContain("legacy = true");

    const moved = join(root, "saved-legacy.d.ts.map");
    await rename(editedPath, moved);
    const second = await Effect.runPromise(buildAuthor(root));
    expect(second.exitCode).toBe(0);
    expect(second.outputs).toEqual([
      "dist/index.d.ts",
      "dist/index.d.ts.map",
      "dist/index.js",
      "dist/package.json",
    ]);
    expect((await readdir(dist)).sort()).toEqual([
      "index.d.ts",
      "index.d.ts.map",
      "index.js",
      "notes.txt",
      "package.json",
    ]);
    expect(await readFile(moved, "utf8")).toBe(edited);
    expect(await readFile(join(dist, "notes.txt"), "utf8")).toBe("user file\n");
    expect(await readdir(join(root, "authored-declarations"))).toEqual(["note.txt"]);
    expect(await readFile(join(root, "author.tsbuildinfo"), "utf8")).toBe(authoredInfo);
    expect((await readdir(root)).filter((name) => name.startsWith(".lando-plugin-build.stage-"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test("a real declaration failure leaves the last generation byte-for-byte unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-failed-generation-"));
  try {
    await writeIncrementalPlugin(root);
    const original = await Effect.runPromise(buildAuthor(root));
    expect(original.exitCode).toBe(0);
    const paths = [...original.outputs, ".lando-plugin-build/outputs.json"];
    const before = await Promise.all(paths.map((path) => readFile(join(root, path))));
    await writeFile(join(root, "src/index.ts"), "export const value: string = 2;\n");

    const failed = await Effect.runPromise(buildAuthor(root));
    expect(failed.exitCode).not.toBe(0);
    expect(failed.outputs).toEqual([]);
    const after = await Promise.all(paths.map((path) => readFile(join(root, path))));
    expect(after).toEqual(before);
    expect((await readdir(root)).filter((name) => name.startsWith(".lando-plugin-build.stage-"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test("a previous dist without a receipt is adopted only where it matches the new generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-legacy-output-"));
  try {
    await writeIncrementalPlugin(root);
    const first = await Effect.runPromise(buildAuthor(root));
    expect(first.exitCode).toBe(0);
    await rename(join(root, ".lando-plugin-build"), join(root, "archived-build-state"));
    const entry = join(root, "dist/index.js");
    const original = await readFile(entry);
    const declaration = join(root, "dist/index.d.ts");
    const originalDeclaration = await readFile(declaration);
    await writeFile(entry, "user-authored content\n");
    await writeFile(declaration, "user-authored declaration\n");
    await writeFile(join(root, "dist/unowned.js"), "leave alone\n");

    const rejected = await Effect.runPromiseExit(buildAuthor(root));
    expect(Exit.isFailure(rejected)).toBe(true);
    if (Exit.isSuccess(rejected)) throw new Error("Expected the ownership check to fail");
    expect(JSON.stringify(rejected.cause)).toContain("Move the conflicting files aside");
    expect(JSON.stringify(rejected.cause)).toContain("dist/index.js");
    expect(JSON.stringify(rejected.cause)).toContain("dist/index.d.ts");
    expect(await readFile(entry, "utf8")).toBe("user-authored content\n");
    expect(await readFile(declaration, "utf8")).toBe("user-authored declaration\n");

    await writeFile(entry, original);
    await writeFile(declaration, originalDeclaration);
    const timestamp = new Date("2020-01-01T00:00:00Z");
    await utimes(entry, timestamp, timestamp);
    const before = await stat(entry);
    const next = await Effect.runPromise(buildAuthor(root));
    expect(next.exitCode).toBe(0);
    expect(next.outputs).not.toContain("dist/unowned.js");
    const after = await stat(entry);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(await readFile(join(root, "dist/unowned.js"), "utf8")).toBe("leave alone\n");
    expect((await readdir(join(root, "dist"))).sort()).toEqual([
      "index.d.ts",
      "index.js",
      "package.json",
      "unowned.js",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

test.each(["dist", ".lando-plugin-build"])(
  "publication refuses a redirected %s without writing to its target",
  async (redirected) => {
    const root = await mkdtemp(join(tmpdir(), "lando-plugin-redirected-output-"));
    try {
      const project = join(root, "plugin");
      await writeIncrementalPlugin(project);
      const other = join(root, "other");
      await mkdir(other);
      await writeFile(join(other, "sentinel"), "keep\n");
      await symlink(other, join(project, redirected), "junction");

      const rejected = await Effect.runPromiseExit(buildAuthor(project));
      expect(Exit.isFailure(rejected)).toBe(true);
      expect(await readdir(other)).toEqual(["sentinel"]);
      expect(await readFile(join(other, "sentinel"), "utf8")).toBe("keep\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  45_000,
);

test("builds a standalone split artifact with lazy private dependencies and host peer identity", async () => {
  // Given a composite author project with a public operation and a lazy command.
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-artifact-"));
  const marker = `lando-plugin-artifact-${root}`;
  try {
    const source = join(root, "author");
    await mkdir(join(source, "src"), { recursive: true });
    await symlink(
      resolve(import.meta.dir, "../../../node_modules"),
      join(source, "node_modules"),
      "junction",
    );
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({
        name: "artifact-fixture",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./src/index.ts", "./operations": "./src/operations.ts" },
        landoPlugin: { name: "artifact-fixture", version: "1.0.0", api: 4, entry: "./src/index.ts" },
        dependencies: { semver: "^7.8.5" },
        peerDependencies: { "@lando/sdk": "*", effect: "*" },
      }),
    );
    await writeFile(
      join(source, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          composite: true,
          strict: true,
          skipLibCheck: true,
          module: "ESNext",
          target: "ESNext",
          moduleResolution: "bundler",
          allowImportingTsExtensions: true,
          types: ["bun"],
        },
        include: ["src/**/*.ts"],
      }),
    );
    await writeFile(
      join(source, "src/index.ts"),
      `
      import { Errors } from "@lando/sdk";
      import { PluginLoadError } from "@lando/sdk/errors";
      import { Effect, Exit } from "effect";
      import { succeed } from "effect/Effect";
      export const peers = [Errors.PluginLoadError, PluginLoadError, Effect.succeed, succeed];
      export const loadCommand = () => import("./command.ts");
    `,
    );
    await writeFile(
      join(source, "src/command.ts"),
      `
      export const run = () => import("./implementation.ts").then((module) => module.inspect());
    `,
    );
    await writeFile(
      join(source, "src/implementation.ts"),
      `
      import { valid } from "semver";
      Reflect.set(globalThis, ${JSON.stringify(marker)}, true);
      export const inspect = () => valid("1.2.3");
    `,
    );
    await writeFile(join(source, "src/operations.ts"), 'export { inspect } from "./implementation.ts";\n');

    // When the shared builder emits an artifact relocated away from source and node_modules.
    const result = await Effect.runPromise(
      pluginBuild({ cwd: source }).pipe(Effect.provide(BunProcessRunner.layer)),
    );
    expect(result.exitCode).toBe(0);
    const artifact = join(root, "installed");
    await cp(join(source, "dist"), artifact, { recursive: true });
    await rm(source, { recursive: true, force: true });
    const loaded = await loadInstalledPlugin(artifact);
    const loadCommand = loaded.module?.loadCommand;
    if (typeof loadCommand !== "function") throw new TypeError("Artifact must export loadCommand");
    const command: unknown = await loadCommand();

    // Then descriptor/help loading stays lazy, peers stay host-owned, and private code is portable.
    expect(loaded.manifest.entry).toBe("./index.js");
    expect(loaded.module?.peers).toEqual([PluginLoadError, PluginLoadError, Effect.succeed, Effect.succeed]);
    expect(Reflect.has(globalThis, marker)).toBe(false);
    if (
      typeof command !== "object" ||
      command === null ||
      !("run" in command) ||
      typeof command.run !== "function"
    ) {
      throw new TypeError("Artifact command must export run");
    }
    expect(await command.run()).toBe("1.2.3");
    const operations = await importAuthorModule(join(artifact, "operations.js"));
    if (
      typeof operations !== "object" ||
      operations === null ||
      !("inspect" in operations) ||
      typeof operations.inspect !== "function"
    ) {
      throw new TypeError("Artifact must export inspect");
    }
    expect(operations.inspect()).toBe("1.2.3");
  } finally {
    Reflect.deleteProperty(globalThis, marker);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
