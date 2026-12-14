import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PLUGIN_NEW_TEMPLATE_IDS,
  materializePluginScaffold,
  planPluginScaffold,
} from "../../src/operations/plugin-scaffold";

const AUTHORING = {
  devDependencies: {
    "@lando/sdk": `file:./vendor/lando-sdk-${"a".repeat(64)}.tgz`,
    effect: "4.2.1",
    "@types/bun": "1.4.5",
    typescript: "7.0.2",
    "@types/node": "24.13.3",
    "@typescript/typescript6": "6.0.2",
  },
  overrides: {
    "@typescript/typescript6": { "@typescript/old": "npm:typescript@6.0.3" },
  },
} as const;

describe("plugin scaffold", () => {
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
        authoring: AUTHORING,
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

  test("only includes the supported authoring pins in package.json", () => {
    const authoring = { ...AUTHORING, name: "wrong-name", packageManager: "bun@1.2.3" };
    const plan = planPluginScaffold({
      name: "@lando/test-scaffold",
      template: "bare",
      cspace: "test",
      description: "Scaffold test fixture",
      authoring,
    });

    const manifest = JSON.parse(plan.files["package.json"]);
    expect(manifest.name).toBe("@lando/test-scaffold");
    expect(manifest).not.toHaveProperty("packageManager");
    expect(manifest.devDependencies).toEqual(AUTHORING.devDependencies);
    expect(manifest.overrides).toEqual(AUTHORING.overrides);
  });

  for (const template of PLUGIN_NEW_TEMPLATE_IDS) {
    test(`authors a self-contained package for ${template}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "plugin-scaffold-"));
      const destination = join(root, "installed");
      const preview = join(root, "planned");
      const input = {
        name: "@lando/test-scaffold",
        template,
        cspace: "test",
        description: `Résumé: "It's Lando" 🐚`,
        authoring: AUTHORING,
      };

      try {
        const plan = planPluginScaffold(input);
        expect(await readdir(root)).toEqual([]);

        const result = await materializePluginScaffold({ ...input, destination });
        expect(await plan.materialize(preview)).toEqual({ ...result, destination: preview });

        expect(Object.keys(plan.files).sort()).toEqual([...result.files]);
        for (const [path, text] of Object.entries(plan.files)) {
          const authored = Buffer.from(text);
          expect(await readFile(join(destination, path))).toEqual(authored);
          expect(await readFile(join(preview, path))).toEqual(authored);
        }

        // Then: the package declares only development pins, and every one names the kit.
        const packageJson = await Bun.file(join(destination, "package.json")).json();
        expect(packageJson.dependencies).toBeUndefined();
        expect(packageJson.devDependencies).toEqual(AUTHORING.devDependencies);
        expect(packageJson.overrides).toEqual(AUTHORING.overrides);
        expect(packageJson.scripts).toEqual({
          test: "lando meta:plugin:test",
          build: "lando meta:plugin:build",
          link: "lando meta:plugin:link",
          typecheck: "tsc -b",
          clean: "rm -rf dist .tsbuildinfo",
        });
        expect(packageJson.landoPlugin).toMatchObject({
          name: "@lando/test-scaffold",
          api: 4,
          description: input.description,
          entry: "./src/index.ts",
          requires: { "@lando/core": "^4.0.0" },
        });
        expect(Bun.YAML.parse(plan.files["plugin.yaml"])).toHaveProperty("description", input.description);
        expect(await Bun.file(join(destination, "tsconfig.json")).json()).toMatchObject({
          compilerOptions: { rootDir: ".", types: ["bun"], noEmit: true },
          include: ["./src/**/*.ts", "./test/**/*.ts"],
        });
        expect(result.files).toEqual([
          ".gitignore",
          "README.md",
          "package.json",
          "plugin.yaml",
          "src/config.ts",
          "src/index.ts",
          "src/service.ts",
          "test/plugin.test.ts",
          "tsconfig.json",
        ]);
        expect(plan.files[".gitignore"]).toBe(
          "node_modules/\ndist/\n.tsbuildinfo\n.lando-plugin-build/\n.lando-plugin-build.lck\n",
        );

        // Then: the generated sources keep the documented Effect 4 shapes.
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
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
