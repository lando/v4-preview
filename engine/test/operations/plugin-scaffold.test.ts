import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import rootManifest from "../../../package.json";
import { PLUGIN_NEW_TEMPLATE_IDS, materializePluginScaffold } from "../../src/operations/plugin-scaffold";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

const removeFixture = async (destination: string, links: readonly string[]): Promise<void> => {
  // Unlink only the directory links created by this fixture before recursive cleanup.
  // If removing a link fails, leave the fixture alone rather than risk traversing its target.
  for (const link of links) {
    await unlink(link).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
  }
  await rm(destination, { recursive: true, force: true });
};

describe("plugin scaffold", () => {
  test("fixture cleanup removes dependency links without deleting their targets", async () => {
    const root = await mkdtemp(join(tmpdir(), "plugin-scaffold-cleanup-"));
    const externalTarget = join(root, "disposable-dependency");
    const destination = join(root, "project");
    const dependencyLink = join(destination, "node_modules", "fixture-dependency");
    const sentinel = join(externalTarget, "sentinel.txt");
    const links: string[] = [];
    try {
      await mkdir(externalTarget);
      await Bun.write(sentinel, "keep this dependency");
      await mkdir(dirname(dependencyLink), { recursive: true });
      await symlink(externalTarget, dependencyLink, "junction");
      links.push(dependencyLink);
      await removeFixture(destination, links);
      expect(await Bun.file(sentinel).text()).toBe("keep this dependency");
      await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await removeFixture(destination, links);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fixture cleanup stops if a dependency link cannot be removed", async () => {
    const destination = await mkdtemp(join(tmpdir(), "plugin-scaffold-cleanup-failure-"));
    const directory = join(destination, "not-a-link");
    const sentinel = join(directory, "sentinel.txt");
    try {
      await mkdir(directory);
      await Bun.write(sentinel, "do not recurse");
      await expect(removeFixture(destination, [directory])).rejects.toThrow();
      expect(await Bun.file(sentinel).text()).toBe("do not recurse");
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  });

  test("writes a portable YAML description that matches the package manifest", async () => {
    const description = "a\u007f\u0085\u2028b";
    const destination = await mkdtemp(join(tmpdir(), "lando-portable-plugin-"));
    try {
      await materializePluginScaffold({
        name: "@lando/test-scaffold",
        destination,
        template: "bare",
        cspace: "test",
        description,
      });
      const manifest = await Bun.file(join(destination, "plugin.yaml")).text();
      const pkg = await Bun.file(join(destination, "package.json")).json();
      expect(pkg.landoPlugin.description).toBe(description);
      expect(manifest).not.toMatch(/[\u007f\u0085\u2028]/u);
      expect(Bun.YAML.parse(manifest)).toHaveProperty("description", description);
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  });

  for (const template of PLUGIN_NEW_TEMPLATE_IDS) {
    test(`generates a compiling Effect4 plugin with passing tests for ${template}`, async () => {
      // Given: an external project with explicit local declaration dependencies, not ancestor workspace resolution.
      const destination = await mkdtemp(join(tmpdir(), "plugin-scaffold-"));
      const links: string[] = [];
      try {
        // When
        const result = await materializePluginScaffold({
          name: "@lando/test-scaffold",
          destination,
          template,
          cspace: "test",
          description: "Scaffold test fixture",
        });

        // Then: compile and execute the generated plugin, not a source-text approximation.
        const packageJson = await Bun.file(join(destination, "package.json")).json();
        expect(packageJson.devDependencies["@types/bun"]).toBeDefined();
        for (const dependency of ["@lando/sdk", "effect", "@types/bun"]) {
          const target = join(destination, "node_modules", dependency);
          await mkdir(dirname(target), { recursive: true });
          links.push(target);
          await symlink(await realpath(join(repositoryRoot, "node_modules", dependency)), target, "junction");
        }
        expect(await Bun.file(join(destination, "tsconfig.json")).json()).toMatchObject({
          compilerOptions: { rootDir: ".", types: ["bun"], noEmit: true },
          include: ["./src/**/*.ts", "./test/**/*.ts"],
        });
        expect(packageJson.dependencies.effect).toBe(rootManifest.workspaces.catalog.effect);
        const sources = (
          await Promise.all(
            result.files
              .filter((path) => path.startsWith("src/") && path.endsWith(".ts"))
              .map((path) => Bun.file(join(destination, path)).text()),
          )
        ).join("\n");
        for (const shape of [
          "extends Context.Service<",
          "static readonly layer = Layer.effect(",
          ".of(",
          'Effect.fn("',
        ]) {
          expect(sources).toContain(shape);
        }
        for (const banned of [
          /export\s+(?:const|class|function)\s+\w*Live\b/,
          /Data\.TaggedError/,
          /Date\.now\s*\(/,
          /new Date\s*\(/,
          /@effect\//,
          /function\s+\w+\s*\([^)]*\)[^{]*\{\s*return\s+Effect\.gen\s*\(/,
          /Layer\.succeed\s*\([^,]+,\s*\{/,
          /\bisRecord\b/,
        ]) {
          expect(sources).not.toMatch(banned);
        }
        expect(packageJson.devDependencies.typescript).toBe("^7.0.2");
        const compiler = Bun.spawn(
          [
            process.execPath,
            join(repositoryRoot, "node_modules/@typescript/native/bin/tsc"),
            "-b",
            "tsconfig.json",
          ],
          { cwd: destination, stdout: "pipe", stderr: "pipe" },
        );
        const [compileCode, compileOutput, compileErrors] = await Promise.all([
          compiler.exited,
          new Response(compiler.stdout).text(),
          new Response(compiler.stderr).text(),
        ]);
        expect({ code: compileCode, stdout: compileOutput, stderr: compileErrors }).toEqual({
          code: 0,
          stdout: "",
          stderr: "",
        });
        const runner = Bun.spawn([process.execPath, "test", "./test/plugin.test.ts"], {
          cwd: destination,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [testCode, testOutput, testErrors] = await Promise.all([
          runner.exited,
          new Response(runner.stdout).text(),
          new Response(runner.stderr).text(),
        ]);
        expect({ code: testCode, output: `${testOutput}${testErrors}` }).toMatchObject({ code: 0 });
        expect(`${testOutput}${testErrors}`).toContain("2 pass");
      } finally {
        await removeFixture(destination, links);
      }
    }, 20_000);
  }
});
