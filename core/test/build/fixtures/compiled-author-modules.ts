import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const write = (root: string, files: Readonly<Record<string, string>>): Promise<number[]> =>
  Promise.all(Object.entries(files).map(([path, text]) => Bun.write(resolve(root, path), text)));

/** A plugin whose entry lazily imports a command module that has its own relative import. */
export const writeLinkedPluginFixture = async (root: string): Promise<void> => {
  const manifest = {
    name: "@acme/lando-plugin-compiled",
    version: "0.0.0",
    api: 4,
    bootstrap: "app",
    description: "Compiled-binary fixture",
    entry: "./src/index.ts",
    requires: { "@lando/core": "^4.0.0" },
    contributes: { commands: [{ id: "compiled:hello", summary: "Say hello from disk." }] },
  };
  await mkdir(resolve(root, "src/commands"), { recursive: true });
  await write(root, {
    "package.json": JSON.stringify({
      ...manifest,
      type: "module",
      main: "./src/index.ts",
      landoPlugin: manifest,
    }),
    "src/index.ts": `
      import { definePlugin } from "@lando/sdk/plugins";
      import { PluginManifest } from "@lando/sdk/schema";
      import { Schema } from "effect";
      const manifest = Schema.decodeSync(PluginManifest)(${JSON.stringify(manifest)});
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
  });
};

/** A programmatic recipe directory; the basename must equal the recipe id. */
export const writeRecipeTsFixture = async (root: string): Promise<void> => {
  await mkdir(root, { recursive: true });
  await write(root, {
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
  });
};
