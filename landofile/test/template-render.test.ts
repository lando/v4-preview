import { describe, expect, test } from "bun:test";
import { LandofileParseError } from "@lando/sdk/errors";
import { override, valueOriginAt } from "@lando/sdk/landofile";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import { PluginManifest } from "@lando/sdk/schema";
import type { CompiledTemplate, TemplateEngine } from "@lando/sdk/template";
import { Effect, Result, Schema } from "effect";

import { recordEnvironment } from "../src/environment-dependencies.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "../src/load-expression-file.ts";
import { prepareLandofileContent } from "../src/source.ts";
import { buildTemplateEngineRegistry, renderLandofileTemplate } from "../src/template-render.ts";

const ctx = (env: Record<string, string> = {}): TemplateRenderContext => ({
  bootstrapLevel: "minimal",
  env,
  scope: "landofile",
});

const fakeEngine = (id: string): TemplateEngine => ({
  id,
  extensions: [`.${id}`],
  capabilities: {
    wholeFile: true,
    stringInterpolation: false,
    partials: false,
    unsafe: false,
  },
  compile: (input) =>
    Effect.succeed({
      engineId: id,
      sourceId: input.id,
      run: (context: TemplateRenderContext) => input.source.replaceAll("{{env.APP}}", context.env.APP ?? ""),
    } satisfies CompiledTemplate),
  render: (template, context) => Effect.succeed(template.run(context)),
});

const moduleWithEngine = (name: string, engineId: string): LandoPluginModule => ({
  name,
  manifest: Schema.decodeSync(PluginManifest)({
    name,
    version: "1.0.0",
    api: 4,
    contributes: { templateEngines: [engineId] },
  }),
  templateEngines: new Map([[engineId, fakeEngine(engineId)]]),
});

const moduleWithoutEngines = (name: string): LandoPluginModule => ({
  name,
  manifest: Schema.decodeSync(PluginManifest)({
    name,
    version: "1.0.0",
    api: 4,
  }),
});

describe("buildTemplateEngineRegistry (injected modules)", () => {
  test("resolves engines from injected descriptor modules", () => {
    // Given: fake modules, one contributing a template engine.
    const modules = [
      moduleWithoutEngines("@lando/no-engines"),
      moduleWithEngine("@lando/fake-engine", "fake"),
    ];

    // When: a registry is built from those modules.
    const registry = buildTemplateEngineRegistry(modules);

    // Then: the built-in and contributed engines are present.
    expect([...registry.keys()]).toEqual(["lando", "fake"]);
    expect(registry.get("fake")?.id).toBe("fake");
  });

  test("a contribution cannot replace the reserved lando engine", async () => {
    const plugin = moduleWithEngine("@lando/replacement", "lando");
    const registry = buildTemplateEngineRegistry([plugin]);
    expect(registry.get("lando")).not.toBe(plugin.templateEngines?.get("lando"));

    const rendered = await Effect.runPromise(
      renderLandofileTemplate({
        filePath: "/app/.lando.yml",
        content: "template: lando\nname: {{ upper(env.APP) }}",
        registry: new Map([["lando", fakeEngine("lando")]]),
        context: ctx({ APP: "demo" }),
      }),
    );
    expect(rendered).toBe("\nname: DEMO");
  });

  test("first-wins when two modules contribute the same engine id", () => {
    // Given: two modules providing the same id with distinct engine objects.
    const first = fakeEngine("shared");
    const second = fakeEngine("shared");
    const modules: ReadonlyArray<LandoPluginModule> = [
      {
        name: "@lando/first",
        manifest: Schema.decodeSync(PluginManifest)({
          name: "@lando/first",
          version: "1.0.0",
          api: 4,
          contributes: { templateEngines: ["shared"] },
        }),
        templateEngines: new Map([["shared", first]]),
      },
      {
        name: "@lando/second",
        manifest: Schema.decodeSync(PluginManifest)({
          name: "@lando/second",
          version: "1.0.0",
          api: 4,
          contributes: { templateEngines: ["shared"] },
        }),
        templateEngines: new Map([["shared", second]]),
      },
    ];

    // When: a registry is built.
    const registry = buildTemplateEngineRegistry(modules);

    // Then: the first contributor wins.
    expect(registry.get("shared")).toBe(first);
  });
});

test("template rendering records only the environment keys it reads", async () => {
  const environmentRecorder = recordEnvironment({ INSTANCE_NAME: "sample", OTHER: "ignored" });
  const rendered = await Effect.runPromise(
    renderLandofileTemplate({
      filePath: ".lando.yml",
      content: "template: lando\nname: {{ env.INSTANCE_NAME }}\n",
      environmentRecorder,
    }),
  );
  expect(rendered).toContain("name: sample");
  expect(environmentRecorder.dependencies()).toEqual({ _tag: "Names", names: ["INSTANCE_NAME"] });
});

test("keeps the rendered literal key as its provenance path", async () => {
  const path = ["services", "web", "environment", "KEY{{ literal }}"];
  const prepared = await Effect.runPromise(
    prepareLandofileContent(
      "/app/.lando.yml",
      'template: lando\nname: app\nservices:\n  web:\n    environment:\n      "KEY{{{{ literal }}": world\n',
      { appRoot: "/app", layer: "canonical", policy: DEFAULT_LANDOFILE_LOAD_POLICY },
    ),
  );
  expect(valueOriginAt(prepared.value.provenance.origins, path).source).toEqual({
    file: "/app/.lando.yml",
    layer: "canonical",
    path,
  });
});

test.each([
  ["KEY{{{{ literal }}", "KEY{{ literal }}"],
  ["KEY$${LITERAL}", "KEY${LITERAL}"],
])("keeps the override at the decoded template key %s", async (authored, decoded) => {
  const prepared = await Effect.runPromise(
    prepareLandofileContent(
      "/app/.lando.yml",
      `template: lando\nname: app\nx-keys:\n  "${authored}": !override\n    replacement: new\n`,
      { appRoot: "/app", layer: "canonical", policy: DEFAULT_LANDOFILE_LOAD_POLICY },
    ),
  );
  expect(prepared.value.value).toMatchObject({
    "x-keys": { [decoded]: override({ replacement: "new" }) },
  });
});

test("each authored entry keeps its provenance when brace counts differ", async () => {
  const prepared = await Effect.runPromise(
    prepareLandofileContent(
      "/app/.lando.yml",
      [
        "template: lando",
        "name: app",
        "x-keys:",
        '  "KEY{{{{":',
        "    first: value",
        '  "KEY{{{{{{{{":',
        "    second: value",
      ].join("\n"),
      { appRoot: "/app", layer: "canonical", policy: DEFAULT_LANDOFILE_LOAD_POLICY },
    ),
  );
  for (const path of [
    ["x-keys", "KEY{{", "first"],
    ["x-keys", "KEY{{{{", "second"],
  ])
    expect(valueOriginAt(prepared.value.provenance.origins, path).source.path).toEqual(path);
});

test("rejects differently spelled keys that become equal after rendering", async () => {
  const path = ["services", "web", "environment", "KEY{{ literal }}"];
  const failure = await Effect.runPromise(
    prepareLandofileContent(
      "/app/.lando.yml",
      [
        "template: lando",
        "name: app",
        "services:",
        "  web:",
        "    environment:",
        '      "KEY{{{{ literal }}": first',
        String.raw`      "KEY\u007b\u007b literal }}": second`,
      ].join("\n"),
      { appRoot: "/app", layer: "canonical", policy: DEFAULT_LANDOFILE_LOAD_POLICY },
    ).pipe(Effect.flip),
  );
  expect(failure.message).toContain("same key after template rendering");
  expect(failure).toMatchObject({ issues: [{ path, source: { file: "/app/.lando.yml", path } }] });
});

describe("renderLandofileTemplate (injected module registry)", () => {
  test("renders via an engine contributed by injected modules", async () => {
    // Given: a registry built from a fake handlebars-like module.
    const registry = buildTemplateEngineRegistry([moduleWithEngine("@lando/fake-hb", "fakehb")]);

    // When: a Landofile declares that engine.
    const result = await Effect.runPromise(
      renderLandofileTemplate({
        filePath: "/app/.lando.yml",
        content: "template: fakehb\nname: {{env.APP}}",
        registry,
        context: ctx({ APP: "demo" }),
      }).pipe(Effect.result),
    );

    // Then: the injected engine renders and the directive line is blanked.
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(result.success).toBe("\nname: demo");
  });

  test("a contributed engine still owns the unreserved handlebars id", async () => {
    const registry = buildTemplateEngineRegistry([moduleWithEngine("@lando/custom-engine", "handlebars")]);
    const result = await Effect.runPromise(
      renderLandofileTemplate({
        filePath: "/app/.lando.yml",
        content: "template: handlebars\nname: {{env.APP}}",
        registry,
        context: ctx({ APP: "demo" }),
      }),
    );
    expect(result).toBe("\nname: demo");
  });

  test("unknown engine fails with LandofileParseError when modules lack it", async () => {
    // Given: modules that only contribute `known`.
    const registry = buildTemplateEngineRegistry([moduleWithEngine("@lando/known", "known")]);

    // When: the Landofile asks for an engine not in those modules.
    const result = await Effect.runPromise(
      renderLandofileTemplate({
        filePath: "/app/.lando.yml",
        content: "template: nope\nname: x",
        registry,
        context: ctx(),
      }).pipe(Effect.result),
    );

    // Then: unknown-engine error is preserved on the directive line.
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(LandofileParseError);
      expect(result.failure.line).toBe(1);
      expect(result.failure.message).toContain("nope");
      expect(result.failure.message).toContain("known");
    }
  });
});
