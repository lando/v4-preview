import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

const writeFiles = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(resolve(root, path, ".."), { recursive: true });
      await Bun.write(resolve(root, path), text);
    }),
  );
};

const runJson = async (cmd: ReadonlyArray<string>, cwd: string, env: Env) => {
  const proc = Bun.spawn({ cmd: [...cmd], cwd, env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, envelope: JSON.parse(stdout) as unknown, output: stderr + stdout };
};

const landofileApp = (name: string, localLayer: string) => ({
  ".lando.yml": `name: ${name}\nservices:\n  web:\n    type: nginx\n`,
  ".lando.local.ts": `
    import { defineLandofile } from "@lando/sdk";
    import { Effect } from "effect";
    ${localLayer}
  `,
});

const pluginManifest = {
  name: "@acme/lando-plugin-compiled",
  version: "0.0.0",
  api: 4,
  bootstrap: "app",
  description: "Compiled-binary fixture",
  entry: "./src/index.ts",
  requires: { "@lando/core": "^4.0.0" },
  contributes: { commands: [{ id: "compiled:hello", summary: "Say hello from disk." }] },
};

/** The entry lazily imports a command module that has its own relative import. */
const linkedPlugin = {
  "package.json": JSON.stringify({
    ...pluginManifest,
    type: "module",
    main: "./src/index.ts",
    landoPlugin: pluginManifest,
  }),
  "src/index.ts": `
    import { definePlugin } from "@lando/sdk/plugins";
    import { PluginManifest } from "@lando/sdk/schema";
    import { Schema } from "effect";
    const manifest = Schema.decodeSync(PluginManifest)(${JSON.stringify(pluginManifest)});
    export const plugin = definePlugin({
      name: manifest.name,
      manifest,
      commands: new Map([["compiled:hello", () => import("./commands/hello.ts").then((module) => module.spec)]]),
    });
  `,
  "src/commands/hello.ts": `
    import { Effect, Schema } from "effect";
    import { suffix } from "./suffix.ts";
    export const spec = {
      id: "compiled:hello",
      namespace: "compiled",
      bootstrap: "none",
      resultSchema: Schema.Struct({ message: Schema.String }),
      run: () => Effect.succeed({ message: \`hello \${suffix}\` }),
    };
  `,
  "src/commands/suffix.ts": `export const suffix = "from disk";\n`,
};

const recipeTs = {
  "recipe.ts": `
    import { defineRecipe } from "@lando/sdk/schema";
    export default defineRecipe({
      id: "compiled-recipe",
      title: "Compiled recipe",
      description: "Loads recipe.ts from disk in the compiled binary.",
      version: "1.0.0",
      config: { runtime: 4, services: { tools: { type: "lando", image: "busybox:1.37", command: "sleep infinity" } } },
    });
  `,
};

/**
 * The compiled binary imports every kind of author module from disk (a TypeScript Landofile
 * layer, a linked plugin entry and its command module, and `recipe.ts`), while `new Function`
 * inside one still throws. Bun's `=strict` code-generation level refuses all of these loads.
 */
export const expectCompiledAuthorModulesLoad = async (
  binary: string,
  root: string,
  env: Env,
): Promise<void> => {
  const tsApp = resolve(root, "ts-app");
  await writeFiles(
    tsApp,
    landofileApp(
      "compiled-author",
      `export default () => Effect.succeed(defineLandofile({ services: { web: { environment: { EXTRA: "host-modules" } } } }));`,
    ),
  );
  const unapproved = await runJson([binary, "app:config", "--format=json"], tsApp, env);
  expect(unapproved.exitCode).toBe(1);
  expect(unapproved.envelope).toMatchObject({
    command: "app:config",
    ok: false,
    error: { _tag: "HostApprovalRequiredError", items: [{ kind: "typescript" }] },
  });
  const config = await runJson([binary, "app:config", "--trust-project", "--format=json"], tsApp, env);
  expect(config.exitCode, config.output).toBe(0);
  expect(config.envelope).toMatchObject({
    ok: true,
    result: { landofile: { services: { web: { environment: { EXTRA: "host-modules" } } } } },
  });

  const codegenApp = resolve(root, "codegen-app");
  await writeFiles(
    codegenApp,
    landofileApp(
      "compiled-codegen",
      `const generated = new Function("return 'generated'")();
      export default () => Effect.succeed(defineLandofile({ services: { web: { environment: { EXTRA: generated } } } }));`,
    ),
  );
  const refused = await runJson([binary, "app:config", "--trust-project", "--format=json"], codegenApp, env);
  expect(refused.exitCode).toBe(1);
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: {
      _tag: "LandofileParseError",
      message: expect.stringContaining("Code generation from strings disallowed"),
    },
  });

  const plugin = resolve(root, "plugin");
  await writeFiles(plugin, linkedPlugin);
  const linked = await runJson([binary, "meta:plugin:link", plugin, "--format=json"], root, env);
  expect(linked.exitCode, linked.output).toBe(0);
  const command = await runJson([binary, "compiled:hello", "--format=json"], root, env);
  expect(command.exitCode, command.output).toBe(0);
  expect(command.envelope).toMatchObject({ ok: true, result: { message: "hello from disk" } });

  const recipe = resolve(root, "compiled-recipe");
  await writeFiles(recipe, recipeTs);
  const validated = await runJson(
    [binary, "meta:recipes:validate", recipe, "--trust", "--format=json"],
    root,
    env,
  );
  expect(validated.exitCode, validated.output).toBe(0);
  expect(validated.envelope).toMatchObject({ ok: true, result: { valid: true, id: "compiled-recipe" } });
};
