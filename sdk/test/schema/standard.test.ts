import { describe, expect, test } from "bun:test";
import { override } from "@lando/sdk/landofile";
import {
  GlobalConfig,
  LandofileShape,
  PluginManifest,
  RecipeManifest,
  getEditorJsonSchema,
} from "@lando/sdk/schema";
import {
  GlobalConfigStandardJSONSchema,
  GlobalConfigStandardSchema,
  LandofileStandardJSONSchema,
  LandofileStandardSchema,
  PluginManifestStandardJSONSchema,
  PluginManifestStandardSchema,
  RecipeManifestStandardJSONSchema,
  RecipeManifestStandardSchema,
} from "@lando/sdk/schema/standard";
import { Schema } from "effect";

const contracts = [
  { schema: LandofileStandardSchema, json: LandofileStandardJSONSchema, input: { name: "demo" } },
  { schema: GlobalConfigStandardSchema, json: GlobalConfigStandardJSONSchema, input: {} },
  {
    schema: PluginManifestStandardSchema,
    json: PluginManifestStandardJSONSchema,
    input: { name: "@lando/example", version: "1.0.0", api: 4 },
  },
  {
    schema: RecipeManifestStandardSchema,
    json: RecipeManifestStandardJSONSchema,
    input: { id: "example", title: "Example", description: "Example recipe", version: "1.0.0" },
  },
] as const;

const invalidLandofiles = [
  { input: { name: "demo", typo: true }, path: ["typo"] },
  { input: { name: 5 }, path: ["name"] },
  { input: { name: "demo", services: { web: { imgae: "nginx" } } }, path: ["services", "web", "imgae"] },
] as const;

describe("Standard Schema views", () => {
  test("decodes valid input through the public subpath", async () => {
    for (const { schema, input } of contracts) {
      // Given a valid wire value, when a Standard Schema consumer validates it.
      const result = await schema["~standard"].validate(input);
      // Then the decoded value (including defaults) matches the canonical decoder.
      expect(JSON.stringify(result)).toBe(JSON.stringify({ value: Schema.decodeUnknownSync(schema)(input) }));
      expect(schema["~standard"].vendor).toBe("effect");
      expect(schema["~standard"].version).toBe(1);
    }
  });

  test("a manifest without a version is not told that Landofile version was removed", async () => {
    const { id, title, description } = contracts[3].input;
    const result = await RecipeManifestStandardSchema["~standard"].validate({ id, title, description });
    expect(result.issues).toEqual([expect.objectContaining({ path: ["version"] })]);
    expect(result.issues?.[0]?.message).not.toContain("removed");
  });

  test("reports invalid input paths", async () => {
    for (const { input, path } of invalidLandofiles) {
      // Given an invalid wire value, when validation runs with excess-key rejection.
      const result = await LandofileStandardSchema["~standard"].validate(input);
      // Then the consumer receives a located issue, not a successful stripped value.
      expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path })]));
    }
  });

  test("reports a nested deprecation schedule error after applying its default", async () => {
    const input = {
      tooling: {
        old: {
          service: "web",
          cmd: "echo old",
          deprecated: { since: "4.2.0", removeIn: "4.1.0", note: "Use new instead." },
        },
      },
    };
    expect(await LandofileStandardSchema["~standard"].validate(input)).toEqual({
      issues: [
        {
          path: ["tooling", "old", "deprecated"],
          message: "removeIn must be a later release than since.",
        },
      ],
    });
  });

  test("returns Standard Schema issue objects for every wrapper", async () => {
    // Given an excess property on each otherwise valid contract.
    for (const { schema, input } of contracts) {
      // When a Standard Schema consumer validates it.
      const result = await schema["~standard"].validate({ ...input, typo: true });
      // Then diagnostics retain the V1 path/message shape without Lando-only metadata.
      expect(result).toEqual({ issues: [{ path: ["typo"], message: "Expected no excess property" }] });
    }
  });

  test("collects every issue when multiple fields are invalid", async () => {
    // Given independent invalid fields, when validation runs.
    const result = await LandofileStandardSchema["~standard"].validate({ name: 5, typo: true });
    // Then errors are accumulated rather than short-circuited.
    expect(result.issues?.map((issue) => issue.path)).toEqual(expect.arrayContaining([["name"], ["typo"]]));
  });

  test.each([
    ["plain text", "maybe"],
    ["native override", override("maybe")],
  ])("normalizes a wrong-type boolean supplied as %s", async (_name, allowOverride) => {
    // Given a wrong-type value at a boolean authoring site.
    const input = { services: { api: { allowOverride } } };
    // When a Standard Schema consumer validates it.
    const result = await LandofileStandardSchema["~standard"].validate(input);
    // Then the issue describes the contract, not authoring alternatives or wrapper paths.
    expect(result).toEqual({
      issues: [{ path: ["services", "api", "allowOverride"], message: "Expected boolean" }],
    });
  });

  test("exposes input and output JSON Schema", () => {
    for (const { json } of contracts) {
      // Given a Standard JSON Schema consumer, when it requests either supported dialect.
      for (const target of ["draft-2020-12", "draft-07"] as const) {
        const input = json["~standard"].jsonSchema.input({ target });
        const output = json["~standard"].jsonSchema.output({ target });
        // Then both documents describe objects and retain their declared properties.
        for (const document of [input, output]) {
          const reference = document.$ref;
          const definition =
            typeof reference === "string"
              ? reference
                  .split("/")
                  .reduce<unknown>(
                    (node, key) =>
                      key === "#"
                        ? node
                        : typeof node === "object" && node !== null
                          ? Reflect.get(node, key)
                          : undefined,
                    document,
                  )
              : document;
          expect(definition).toHaveProperty("type", "object");
          expect(definition).toHaveProperty("properties");
        }
      }
      expect(json["~standard"].vendor).toBe("effect");
    }
  });

  test("does not attach Standard views to canonical schemas", () => {
    // Given the views have been imported, when inspecting canonical schema objects.
    for (const schema of [LandofileShape, GlobalConfig, PluginManifest, RecipeManifest]) {
      // Then importing this subpath has not changed another consumer's schema instance.
      expect(schema).not.toHaveProperty("~standard");
    }
  });

  test("keeps YAML registration metadata out of the shared Standard input documents", () => {
    const input = LandofileStandardJSONSchema["~standard"].jsonSchema.input({ target: "draft-07" });
    const { "x-lando-yaml-tags": tags, ...editorInput } = getEditorJsonSchema("LandofileShape");
    expect(tags).toBeDefined();
    expect(input).toEqual(editorInput);
    expect(input.additionalProperties).toBe(false);
    expect(
      LandofileStandardJSONSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
    ).not.toHaveProperty("x-lando-yaml-tags");
  });

  test.each([LandofileStandardJSONSchema, GlobalConfigStandardJSONSchema])(
    "serializes each Standard input draft deterministically",
    (view) => {
      for (const target of ["draft-07", "draft-2020-12"] as const) {
        const { input } = view["~standard"].jsonSchema;
        expect(JSON.stringify(input({ target }))).toBe(JSON.stringify(input({ target })));
      }
    },
  );

  test("imports concrete schema and diagnostic modules rather than the barrel", async () => {
    // Given the subpath source, when collecting its module dependencies.
    const source = await Bun.file(new URL("../../src/schema/standard.ts", import.meta.url)).text();
    const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
    // Then neither a barrel nor another SDK module can pull in the whole schema registry.
    expect(imports.sort()).toEqual([
      "./config.ts",
      "./json-schema-editor.ts",
      "./landofile-authoring.ts",
      "./plugin.ts",
      "./recipe.ts",
      "./validation-issue.ts",
      "effect",
    ]);
  });

  test.each([
    { endpoints: ["http:80"], ok: true },
    { endpoints: ["{{ env.EP }}"], ok: true },
    { endpoints: ["http:{{ env.PORT }}"], ok: true },
    { endpoints: ["${EP}"], ok: false },
    { endpoints: [{ kind: "internal", protocol: "http", port: 8080 }], ok: true },
    { endpoints: [{ _tag: "internal", protocol: "http", port: 8080 }], ok: false },
    { endpoints: ["http:0"], ok: false },
  ] as const)("Standard Schema endpoint wire %j", async ({ endpoints, ok }) => {
    const input = { name: "demo", services: { web: { endpoints: [...endpoints] } } };
    const result = await LandofileStandardSchema["~standard"].validate(input);
    if (ok) expect(result).toHaveProperty("value");
    else expect(result.issues?.some((issue) => issue.path?.[0] === "services")).toBe(true);
  });

  test.each([
    { filters: [{ kind: "addPrefix", prefix: "/v1" }], ok: true },
    { filters: [{ type: "addPrefix", prefix: "/v1" }], ok: false },
  ] as const)("Standard Schema route filter wire %j", async ({ filters, ok }) => {
    const input = {
      name: "demo",
      services: { web: { routes: [{ hostname: "app.test", filters: [...filters] }] } },
    };
    const result = await LandofileStandardSchema["~standard"].validate(input);
    if (ok) expect(result).toHaveProperty("value");
    else expect(result.issues?.length ?? 0).toBeGreaterThan(0);
  });
});
