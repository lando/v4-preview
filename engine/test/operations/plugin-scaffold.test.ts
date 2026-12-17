import { describe, expect, test } from "bun:test";
import { PLUGIN_SCAFFOLD_VARIANTS, planPluginScaffold } from "../../src/operations/plugin-scaffold";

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
  test("renders a portable YAML description that matches the package manifest", () => {
    const description = "a\u007f\u0085\u2028b";
    const files = planPluginScaffold({
      name: "@lando/test-scaffold",
      template: "bare",
      cspace: "test",
      description,
      authoring: AUTHORING,
    });
    const manifest = files["plugin.yaml"];
    const pkg = JSON.parse(files["package.json"]);
    expect(pkg.version).toBe("0.1.0");
    expect(pkg.landoPlugin.version).toBe("0.1.0");
    expect(Bun.YAML.parse(manifest)).toHaveProperty("version", "0.1.0");
    expect(pkg.landoPlugin.description).toBe(description);
    expect(manifest).not.toMatch(/[\u007f\u0085\u2028]/u);
    expect(Bun.YAML.parse(manifest)).toHaveProperty("description", description);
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

    const manifest = JSON.parse(plan["package.json"]);
    expect(manifest.name).toBe("@lando/test-scaffold");
    expect(manifest).not.toHaveProperty("packageManager");
    expect(manifest.devDependencies).toEqual(AUTHORING.devDependencies);
    expect(manifest.overrides).toEqual(AUTHORING.overrides);
  });

  for (const template of PLUGIN_SCAFFOLD_VARIANTS) {
    test(`authors a self-contained package for ${template}`, () => {
      const input = {
        name: "@lando/test-scaffold",
        template,
        cspace: "test",
        description: `Résumé: "It's Lando" 🐚`,
        authoring: AUTHORING,
      };
      const files = planPluginScaffold(input);
      expect(files).toEqual(planPluginScaffold(input));
      const packageJson = JSON.parse(files["package.json"]);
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
      expect(Object.keys(packageJson.landoPlugin.contributes ?? {}).sort()).toEqual(
        template === "service-type"
          ? ["serviceTypes"]
          : template === "provider"
            ? ["providers"]
            : template === "template-engine"
              ? ["templateEngines"]
              : [],
      );
      expect(Bun.YAML.parse(files["plugin.yaml"])).toHaveProperty("description", input.description);
      expect(JSON.parse(files["tsconfig.json"])).toMatchObject({
        compilerOptions: { rootDir: ".", types: ["bun"], noEmit: true },
        include: ["./src/**/*.ts", "./test/**/*.ts"],
      });
      expect(Object.keys(files).sort()).toEqual([
        "README.md",
        "package.json",
        "plugin.yaml",
        "src/config.ts",
        "src/index.ts",
        "src/service.ts",
        "test/plugin.test.ts",
        "tsconfig.json",
      ]);

      // Generated sources keep the documented Effect 4 shapes.
      const sources = Object.entries(files)
        .filter(([path]) => path.startsWith("src/") && path.endsWith(".ts"))
        .map(([, content]) => content)
        .join("\n");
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
    });
  }
});
