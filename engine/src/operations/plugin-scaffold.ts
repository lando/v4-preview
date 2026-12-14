import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PluginManifest } from "@lando/sdk/schema";
import { quoteYamlScalar, yamlMappingKeyText, yamlScalarText } from "@lando/sdk/yaml";
import { Schema } from "effect";

export const PLUGIN_NEW_TEMPLATE_IDS = [
  "service-type",
  "provider",
  "tooling-engine",
  "template-engine",
  "route-filter",
  "config-translator",
  "recipe",
  "bare",
] as const;

export type PluginNewTemplateId = (typeof PLUGIN_NEW_TEMPLATE_IDS)[number];

export interface PluginNewResult {
  readonly name: string;
  readonly destination: string;
  readonly template: PluginNewTemplateId;
  readonly cspace: string;
  readonly files: ReadonlyArray<string>;
}

export const PluginNewResultSchema = Schema.Struct({
  name: Schema.String,
  destination: Schema.String,
  template: Schema.Literals([
    "service-type",
    "provider",
    "tooling-engine",
    "template-engine",
    "route-filter",
    "config-translator",
    "recipe",
    "bare",
  ]),
  cspace: Schema.String,
  files: Schema.Array(Schema.String),
});

interface PluginScaffoldPlanInput {
  readonly name: string;
  readonly template: PluginNewTemplateId;
  readonly cspace: string;
  readonly description: string;
  readonly authoring: {
    readonly devDependencies: Readonly<Record<string, string>>;
    readonly overrides: Readonly<Record<string, Readonly<Record<string, string>>>>;
  };
}

export interface PluginScaffoldInput extends PluginScaffoldPlanInput {
  readonly destination: string;
}

const contributionForTemplate = (
  template: PluginNewTemplateId,
  cspace: string,
): Readonly<Record<string, readonly string[]>> | undefined => {
  const id = `${cspace}-example`;
  switch (template) {
    case "service-type":
      return { serviceTypes: [id] };
    case "provider":
      return { providers: [id] };
    case "template-engine":
      return { templateEngines: [id] };
    case "tooling-engine":
    case "route-filter":
    case "config-translator":
    case "recipe":
    case "bare":
      return undefined;
  }
};

const authoredManifest = (input: PluginScaffoldPlanInput) => {
  const contributes = contributionForTemplate(input.template, input.cspace);
  return {
    name: input.name,
    version: "0.0.0",
    api: 4 as const,
    description: input.description,
    entry: "./src/index.ts",
    requires: { "@lando/core": "^4.0.0" },
    ...(contributes === undefined ? {} : { contributes }),
  };
};

type AuthoredPluginManifest = ReturnType<typeof authoredManifest>;

const renderPackageJson = (input: PluginScaffoldPlanInput, manifest: AuthoredPluginManifest): string => {
  return `${JSON.stringify(
    {
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      type: "module",
      license: "MIT",
      main: manifest.entry,
      types: manifest.entry,
      exports: { ".": manifest.entry },
      files: ["./src", "./dist", "!./dist/**/*.tsbuildinfo", "./plugin.yaml", "./README.md"],
      keywords: ["lando", "lando-plugin", `lando-${input.template}`],
      lando: { manifest: "./plugin.yaml" },
      landoPlugin: Schema.decodeSync(PluginManifest)(manifest),
      // Lando supplies its own SDK and Effect at runtime. These pins exist so the project
      // typechecks, tests, and builds on its own, and nothing here is installed from a registry.
      devDependencies: input.authoring.devDependencies,
      overrides: input.authoring.overrides,
      scripts: {
        test: "lando meta:plugin:test",
        build: "lando meta:plugin:build",
        link: "lando meta:plugin:link",
        typecheck: "tsc -b",
        clean: "rm -rf dist .tsbuildinfo",
      },
    },
    null,
    2,
  )}\n`;
};

const renderPluginYaml = (manifest: AuthoredPluginManifest): string => {
  const lines = [
    `name: ${quoteYamlScalar(manifest.name)}`,
    `version: ${manifest.version}`,
    `api: ${manifest.api}`,
    `description: ${quoteYamlScalar(manifest.description)}`,
    `entry: ${manifest.entry}`,
    "requires:",
    `  "@lando/core": ${manifest.requires["@lando/core"]}`,
  ];
  if (manifest.contributes !== undefined) {
    lines.push("contributes:");
    for (const [key, values] of Object.entries(manifest.contributes)) {
      lines.push(`  ${yamlMappingKeyText(key, "  ")}:`);
      for (const value of values) lines.push(`    - ${yamlScalarText(value)}`);
    }
  }
  return `${lines.join("\n")}\n`;
};

const renderIndexTs = (manifest: AuthoredPluginManifest): string =>
  `import { Schema } from "effect";\n\nimport { definePlugin } from "@lando/sdk/plugins";\nimport { PluginManifest } from "@lando/sdk/schema";\n\nimport { Config } from "./config";\nimport { Greeter } from "./service";\n\nexport const PLUGIN_NAME = ${JSON.stringify(manifest.name)} as const;\n\nexport const manifest = Schema.decodeSync(PluginManifest)(${JSON.stringify(manifest, null, 2)});\n\nexport const config = Config;\n\nexport const services = Greeter.layer;\n\nexport const plugin = definePlugin({\n  name: PLUGIN_NAME,\n  manifest,\n  layer: services,\n});\n`;

const renderConfigTs = (): string =>
  `import { withDefaultKey } from "@lando/sdk/schema";\nimport { Schema } from "effect";\n\nexport const Config = Schema.Struct({\n  enabled: Schema.Boolean.pipe(withDefaultKey(true, { description: "Enable the plugin feature." })),\n});\n\nexport type Config = typeof Config.Type;\n`;

const renderServiceTs = (name: string): string =>
  `import { Context, Effect, Layer } from "effect";

export class Greeter extends Context.Service<Greeter, {
  readonly greet: (name: string) => Effect.Effect<string>;
}>()(${JSON.stringify(`${name}/Greeter`)}) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    return Greeter.of({
      greet: Effect.fn("Greeter.greet")(function* (name: string) {
        return \`Hello, \${name}!\`;
      }),
    });
  }));
}
`;

const renderTest = (name: string): string =>
  `import { describe, expect, test } from "bun:test";
import { Effect } from "effect";

import { manifest } from "../src/index.ts";
import { Greeter } from "../src/service.ts";

describe(${JSON.stringify(name)}, () => {
  test("exports a Lando v4 plugin manifest", () => {
    expect(String(manifest.name)).toBe(${JSON.stringify(name)});
    expect(manifest.api).toBe(4);
    expect(manifest.requires?.["@lando/core"]).toBe("^4.0.0");
  });

  test("greets the supplied name when its layer is provided", async () => {
    // Given
    const name = "Lando";
    const program = Effect.gen(function* () {
      const greeter = yield* Greeter;
      return yield* greeter.greet(name);
    });

    // When
    const greeting = await Effect.runPromise(program.pipe(Effect.provide(Greeter.layer)));

    // Then
    expect(greeting).toBe("Hello, Lando!");
  });
});
`;

const renderTsconfig = (): string =>
  `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        noEmit: true,
        declaration: true,
        rootDir: ".",
        outDir: "./dist",
        tsBuildInfoFile: "./.tsbuildinfo",
        composite: true,
        types: ["bun"],
      },
      include: ["./src/**/*.ts", "./test/**/*.ts"],
      exclude: ["./dist", "./node_modules"],
    },
    null,
    2,
  )}\n`;

const renderReadme = (input: PluginScaffoldPlanInput): string =>
  `# ${input.name}\n\n${input.description}\n\nTemplate: \`${input.template}\`\nContribution namespace: \`${input.cspace}\`\n\n## Development\n\n- \`lando bun run typecheck\` typechecks the plugin with Lando's own TypeScript.\n- \`lando meta:plugin:test\` runs the plugin test suite.\n- \`lando meta:plugin:build\` builds publishable artifacts.\n- \`lando meta:plugin:link\` links this plugin into the local Lando plugin registry.\n`;

const renderFiles = (input: PluginScaffoldPlanInput, manifest: AuthoredPluginManifest) => ({
  "package.json": renderPackageJson(input, manifest),
  "plugin.yaml": renderPluginYaml(manifest),
  "src/index.ts": renderIndexTs(manifest),
  "src/config.ts": renderConfigTs(),
  "src/service.ts": renderServiceTs(manifest.name),
  "test/plugin.test.ts": renderTest(manifest.name),
  "tsconfig.json": renderTsconfig(),
  "README.md": renderReadme(input),
  ".gitignore": "node_modules/\ndist/\n.tsbuildinfo\n.lando-plugin-build/\n.lando-plugin-build.lck\n",
});

/** Render once without touching disk. Materialization only writes these built-in files. */
export const planPluginScaffold = (input: PluginScaffoldPlanInput) => {
  const files = Object.freeze(renderFiles(input, authoredManifest(input)));
  const { name, template, cspace } = input;

  return {
    files,
    materialize: async (destination: string): Promise<PluginNewResult> => {
      for (const [relativePath, content] of Object.entries(files)) {
        const target = join(destination, relativePath);
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, content);
      }
      return { name, destination, template, cspace, files: Object.keys(files).sort() };
    },
  };
};

export const materializePluginScaffold = async (input: PluginScaffoldInput): Promise<PluginNewResult> =>
  planPluginScaffold(input).materialize(input.destination);
