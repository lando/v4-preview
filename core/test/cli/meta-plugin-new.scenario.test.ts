import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { PLUGIN_NEW_TEMPLATE_IDS, planPluginScaffold } from "@lando/engine/operations/plugin-scaffold";
import { Effect, Exit } from "effect";
import { pluginNew, renderPluginNewResult } from "../../src/cli/commands/plugin-new.ts";
import { materializeStagedPlugin } from "../../src/cli/commands/plugin-new-scaffold.ts";
import type { InteractionPrompter } from "../../src/interaction/prompter.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { authoringManifestPins } from "../../src/plugins/authoring-kit/dependencies.ts";
import { createSourceKit } from "../plugins/fixtures/authoring-kit-fixture";
import { listTree } from "./_util/fs-tree.ts";

const scriptedStdin = (lines: ReadonlyArray<string>): NodeJS.ReadableStream =>
  Readable.from(lines.map((line) => `${line}\n`));

const capturingWritable = () => {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
};

const serviceBackedPrompter = (
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): InteractionPrompter => {
  const service = makeInteractionService({ stdin, stdout, stderr });
  return {
    promptAll: (specs, options) =>
      Effect.runPromise(Effect.scoped(service.promptAll(specs, { ...options, mode: "interactive" }))),
    confirm: (spec) => Effect.runPromise(Effect.scoped(service.confirm({ ...spec, mode: "interactive" }))),
    select: (spec) => Effect.runPromise(Effect.scoped(service.select({ ...spec, mode: "interactive" }))),
  };
};

const scaffoldAt = (destination: string): Parameters<typeof materializeStagedPlugin>[0]["scaffold"] => ({
  name: "@acme/lando-plugin-staged",
  destination,
  template: "bare",
  cspace: "acme",
  description: "Staged plugin",
});

let root: string;

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-plugin-new-"));
});

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("meta:plugin:new command", () => {
  test("scaffolds only into the destination and never mutates global state under userDataRoot", async () => {
    const destination = join(root, "demo-plugin");
    const dataRoot = join(root, "data");
    const previous = process.env.LANDO_USER_DATA_ROOT;
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    try {
      await Effect.runPromise(
        pluginNew({
          name: "@acme/lando-plugin-contained",
          destination,
          template: "bare",
          cspace: "acme",
          description: "Contained plugin",
          nonInteractive: true,
        }),
      );
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
      else process.env.LANDO_USER_DATA_ROOT = previous;
    }

    expect(await exists(join(destination, "package.json"))).toBe(true);
    expect(listTree(dataRoot)).toEqual([]);
  });

  test("scaffolds a non-interactive bare plugin with manifest, config schema, tests, tsconfig, and README", async () => {
    const destination = join(root, "demo-plugin");

    const result = await Effect.runPromise(
      pluginNew({
        name: "@acme/lando-plugin-demo",
        destination,
        template: "bare",
        cspace: "acme",
        description: "Demo plugin",
        nonInteractive: true,
      }),
    );

    expect(result.template).toBe("bare");
    expect(result.destination).toBe(destination);
    expect(renderPluginNewResult(result)).toContain("scaffolded-plugin: @acme/lando-plugin-demo");

    const packageJson = JSON.parse(await readFile(join(destination, "package.json"), "utf8")) as {
      name?: string;
      landoPlugin?: {
        api?: number;
        requires?: Record<string, string>;
        contributes?: Record<string, unknown>;
      };
      scripts?: Record<string, string>;
    };
    expect(packageJson.name).toBe("@acme/lando-plugin-demo");
    expect(packageJson.landoPlugin?.api).toBe(4);
    expect(packageJson.landoPlugin?.requires?.["@lando/core"]).toBe("^4.0.0");
    expect(packageJson.scripts?.test).toBe("lando meta:plugin:test");
    expect(packageJson.scripts?.build).toBe("lando meta:plugin:build");
    expect(packageJson.scripts?.link).toBe("lando meta:plugin:link");

    const pluginYaml = await readFile(join(destination, "plugin.yaml"), "utf8");
    expect(pluginYaml).toContain('name: "@acme/lando-plugin-demo"');

    expect(await exists(join(destination, "src", "index.ts"))).toBe(true);
    expect(await exists(join(destination, "src", "config.ts"))).toBe(true);
    expect(await exists(join(destination, "test", "plugin.test.ts"))).toBe(true);
    expect(await exists(join(destination, "tsconfig.json"))).toBe(true);
    expect(await exists(join(destination, "README.md"))).toBe(true);

    const source = await readFile(join(destination, "src", "index.ts"), "utf8");
    expect(source).toContain("Schema.decodeSync(PluginManifest)");
    expect(source).toContain("@acme/lando-plugin-demo");

    const testSource = await readFile(join(destination, "test", "plugin.test.ts"), "utf8");
    expect(testSource).toContain('from "../src/index.ts"');
  });

  for (const template of PLUGIN_NEW_TEMPLATE_IDS) {
    test(`${template} scaffolds a package without reading runtime template files`, async () => {
      const destination = join(root, template);
      const result = await Effect.runPromise(
        pluginNew({
          name: `@acme/lando-plugin-${template}`,
          destination,
          template,
          cspace: "acme",
          description: `${template} plugin`,
          nonInteractive: true,
        }),
      );

      expect(result.template).toBe(template);
      expect(await exists(join(destination, "package.json"))).toBe(true);
      expect(await exists(join(destination, "src", "index.ts"))).toBe(true);
      const packageJson = JSON.parse(await readFile(join(destination, "package.json"), "utf8")) as {
        landoPlugin?: { contributes?: Record<string, unknown> };
      };
      expect(Object.keys(packageJson.landoPlugin?.contributes ?? {}).sort()).toEqual(
        template === "service-type"
          ? ["serviceTypes"]
          : template === "provider"
            ? ["providers"]
            : template === "template-engine"
              ? ["templateEngines"]
              : [],
      );
    }, 30_000);
  }

  test("non-interactive mode requires template, cspace, and description before writing files", async () => {
    const destination = join(root, "incomplete");

    const exit = await Effect.runPromiseExit(
      pluginNew({
        name: "@acme/lando-plugin-incomplete",
        destination,
        nonInteractive: true,
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Success") throw new Error("Expected pluginNew to fail");
    expect(JSON.stringify(exit.cause)).toContain("template");
    expect(JSON.stringify(exit.cause)).toContain("cspace");
    expect(JSON.stringify(exit.cause)).toContain("description");
    expect(await exists(destination)).toBe(false);
  });

  test("non-interactive answers can come from repeatable flags and an answers file", async () => {
    const answersFile = join(root, "answers.json");
    const destination = join(root, "answers-plugin");
    await writeFile(
      answersFile,
      JSON.stringify({ template: "provider", cspace: "file", description: "File description" }),
    );

    const result = await Effect.runPromise(
      pluginNew({
        name: "@acme/lando-plugin-answers",
        destination,
        answers: ["cspace=flag", "description=Flag description"],
        answersFile,
        nonInteractive: true,
      }),
    );

    expect(result.template).toBe("provider");
    expect(result.cspace).toBe("flag");
    const packageJson = JSON.parse(await readFile(join(destination, "package.json"), "utf8")) as {
      description?: string;
      landoPlugin?: { contributes?: Record<string, ReadonlyArray<string>> };
    };
    expect(packageJson.description).toBe("Flag description");
    expect(packageJson.landoPlugin?.contributes?.providers).toEqual(["flag-example"]);
  });

  test("interactive mode prompts for name, template, cspace, and description", async () => {
    const stdout = capturingWritable();
    const stderr = capturingWritable();
    const interaction = serviceBackedPrompter(
      scriptedStdin([
        "@acme/lando-plugin-interactive",
        "template-engine",
        "interactive",
        "Interactive plugin",
      ]),
      stdout.stream,
      stderr.stream,
    );

    const result = await Effect.runPromise(
      pluginNew({
        destination: join(root, "interactive-plugin"),
        interaction,
      }),
    );

    expect(result.name).toBe("@acme/lando-plugin-interactive");
    expect(result.template).toBe("template-engine");
    expect(result.cspace).toBe("interactive");
    expect(stderr.text()).toContain("Plugin package name");
    expect(stderr.text()).toContain("Template");
    expect(stderr.text()).toContain("Contribution namespace");
    expect(stderr.text()).toContain("Description");
    expect(stdout.text()).toBe("");
  });

  test("does not create a destination when the authored files cannot be planned", async () => {
    const destination = join(root, "invalid-plugin");
    const kit = createSourceKit();

    const exit = await Effect.runPromiseExit(
      materializeStagedPlugin({
        scaffold: { ...scaffoldAt(destination), description: "\ud800" },
        source: kit.source,
      }),
    );

    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("unpaired UTF-16 surrogate");
    expect(await readdir(root)).toEqual([]);
  });

  test("removes the stage without publishing when kit preparation is interrupted", async () => {
    const destination = join(root, "interrupted-plugin");
    const controller = new AbortController();
    const kit = createSourceKit({ onPayload: () => controller.abort() });

    const exit = await Effect.runPromiseExit(
      materializeStagedPlugin({ scaffold: scaffoldAt(destination), source: kit.source }),
      { signal: controller.signal },
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(await readdir(destination)).toEqual([]);
  });

  test("publishes nothing and stays retryable when kit preparation fails", async () => {
    // Given: an empty destination and a kit whose payload fails after the scaffold is staged.
    const destination = join(root, "staged-plugin");
    await mkdir(destination);
    const kit = createSourceKit();
    const broken = createSourceKit({
      onPayload: () => {
        throw new Error("synthetic payload failure");
      },
    });

    // When
    const exit = await Effect.runPromiseExit(
      materializeStagedPlugin({
        scaffold: scaffoldAt(destination),
        source: broken.source,
      }),
    );

    // Then: nothing reached the destination and no stage survived, so the same command works.
    expect(exit._tag).toBe("Failure");
    const failure =
      exit._tag === "Failure" ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;
    expect(failure?.error).toMatchObject({ pluginRoot: destination });
    expect(await readdir(destination)).toEqual([]);

    const result = await Effect.runPromise(
      materializeStagedPlugin({ scaffold: scaffoldAt(destination), source: kit.source }),
    );
    expect(result.destination).toBe(destination);
    const plan = planPluginScaffold({
      ...scaffoldAt(destination),
      authoring: authoringManifestPins(kit.descriptor),
    });
    expect(result.files).toEqual(
      [...Object.keys(plan.files), `vendor/lando-sdk-${kit.sdkDigest}.tgz`].sort(),
    );
    for (const [path, text] of Object.entries(plan.files))
      expect(await readFile(join(destination, path), "utf8")).toBe(text);
    expect(JSON.parse(plan.files["package.json"]).devDependencies["@lando/sdk"]).toBe(kit.specifier);
    expect(await exists(join(destination, "node_modules/effect/package.json"))).toBe(true);
    expect(await readdir(destination)).not.toContain(".lando-plugin-scaffold.stage");
  });

  test("creates an absent destination but leaves it empty when preparation fails", async () => {
    // Given: a destination path that does not exist yet.
    const destination = join(root, "absent", "plugin");
    const kit = createSourceKit();
    const broken = createSourceKit({ omit: ["nm/typescript/package.json"] });

    // When
    const exit = await Effect.runPromiseExit(
      materializeStagedPlugin({
        scaffold: scaffoldAt(destination),
        source: broken.source,
      }),
    );

    // Then: the destination exists and is empty, which the next run accepts.
    expect(exit._tag).toBe("Failure");
    expect(await readdir(destination)).toEqual([]);
    await Effect.runPromise(
      materializeStagedPlugin({ scaffold: scaffoldAt(destination), source: kit.source }),
    );
    expect(await exists(join(destination, "plugin.yaml"))).toBe(true);
  });

  test("preserves a file created while the scaffold is being prepared and refuses publication", async () => {
    const destination = join(root, "concurrent-plugin");
    const kit = createSourceKit();

    const exit = await Effect.runPromiseExit(
      materializeStagedPlugin({
        scaffold: scaffoldAt(destination),
        source: {
          ...kit.source,
          plan: {
            ...kit.source.plan,
            payload: async () => {
              await writeFile(join(destination, "keep.txt"), "keep");
              return kit.source.plan.payload();
            },
          },
        },
      }),
    );

    // Then
    expect(exit._tag).toBe("Failure");
    expect(await readFile(join(destination, "keep.txt"), "utf8")).toBe("keep");
    expect(await readdir(destination)).toEqual(["keep.txt"]);
  });

  test("rejects a non-empty destination with NotImplementedError and no phase words", async () => {
    const destination = join(root, "existing-plugin");
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, "keep.txt"), "keep");

    const exit = await Effect.runPromiseExit(
      pluginNew({
        name: "@acme/lando-plugin-existing",
        destination,
        template: "bare",
        cspace: "acme",
        description: "Existing plugin",
        nonInteractive: true,
      }),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("NotImplementedError");
      expect(cause).toContain("not supported");
      expect(cause).not.toMatch(/\bAlpha\b/);
      expect(cause).not.toMatch(/\bBeta\b/);
    }
    expect(await readFile(join(destination, "keep.txt"), "utf8")).toBe("keep");
    expect(await readdir(destination)).toEqual(["keep.txt"]);
  });
});
