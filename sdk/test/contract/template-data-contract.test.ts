import { describe, expect, test } from "bun:test";
import { PluginManifest, decodeTemplateDataPackage } from "@lando/sdk/schema";
import { ContractFailure, inspectTemplateDataContributions } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";

const identity = { name: "@fixture/catalog", version: "1.2.3" };
const template = { id: "starter", path: "templates/starter", summary: "Starter project" };
const recipe = { id: "database", path: "recipes/database", summary: "Example database" };

const packageJson = (contributes: unknown) => ({
  ...identity,
  landoPlugin: { ...identity, api: 4, contributes },
});

const getContractFailure = async (input: unknown): Promise<ContractFailure> => {
  const result = await Effect.runPromise(Effect.result(inspectTemplateDataContributions(input)));
  if (Result.isSuccess(result)) throw new Error("Expected contribution inspection to fail");
  expect(result.failure).toBeInstanceOf(ContractFailure);
  return result.failure;
};

describe("inspectTemplateDataContributions", () => {
  test("returns qualified template and recipe declarations from package metadata", async () => {
    const fixture = packageJson({ templates: [template], recipes: [recipe] });
    const result = await Effect.runPromise(
      inspectTemplateDataContributions({
        ...fixture,
        landoPlugin: { ...fixture.landoPlugin, entry: "./synthetic-entry-that-does-not-exist.js" },
      }),
    );
    expect(result).toEqual([
      {
        ...template,
        kind: "template",
        pluginName: identity.name,
        version: identity.version,
        locator: "plugin:@fixture/catalog/starter",
      },
      {
        ...recipe,
        kind: "recipe",
        pluginName: identity.name,
        version: identity.version,
        locator: "plugin:@fixture/catalog/database",
      },
    ]);
  });

  test("reports an empty catalog for a plugin without contributions", async () => {
    await expect(
      Effect.runPromise(
        inspectTemplateDataContributions({ ...identity, landoPlugin: { ...identity, api: 4 } }),
      ),
    ).resolves.toEqual([]);
  });

  test("qualifies an unscoped plugin name", async () => {
    const fixture = packageJson({ templates: [template] });
    const name = "fixture-catalog";
    const result = await Effect.runPromise(
      inspectTemplateDataContributions({ ...fixture, name, landoPlugin: { ...fixture.landoPlugin, name } }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.locator).toBe("plugin:fixture-catalog/starter");
  });

  test.each(["@fixture", "@fixture//catalog", "@fixture/catalog/extra"])(
    "rejects malformed scoped name %s",
    async (name) => {
      const fixture = packageJson({ templates: [template] });
      const failure = await getContractFailure({
        ...fixture,
        name,
        landoPlugin: { ...fixture.landoPlugin, name },
      });
      expect(failure.assertion).toContain("package.json name");
    },
  );

  test.each([
    ["different name", { name: "@fixture/other" }],
    ["different version", { version: "1.2.4" }],
  ])("rejects a package and manifest with %s", async (_label, overrides) => {
    await getContractFailure({ ...packageJson({ templates: [template] }), ...overrides });
  });

  test.each(["latest", "^1.2.3", "01.2.3", "v1.2.3"])(
    "rejects a noncanonical or inexact package version %s",
    async (version) => {
      const fixture = packageJson({ templates: [template] });
      const failure = await getContractFailure({
        ...fixture,
        version,
        landoPlugin: { ...fixture.landoPlugin, version },
      });
      expect(failure.assertion).toContain("package.json version");
    },
  );

  test.each(["1.2.3-beta.1", "1.2.3+local"])("preserves exact package version %s", async (version) => {
    const fixture = packageJson({ templates: [template] });
    const inspected = await Effect.runPromise(
      inspectTemplateDataContributions({
        ...fixture,
        version,
        landoPlugin: { ...fixture.landoPlugin, version },
      }),
    );
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.version).toBe(version);
  });

  test.each([
    "../starter",
    "/starter",
    "C:/starter",
    "templates\\starter",
    "templates//starter",
    "templates/./starter",
    "templates/CON",
    ".git/starter",
    "templates/end.",
  ])("rejects a nonportable contribution path %s", async (path) => {
    await getContractFailure(packageJson({ templates: [{ ...template, path }] }));
  });

  test.each([
    ["duplicate template IDs", { templates: [template, { ...template, path: "other/starter" }] }],
    [
      "duplicate IDs across kinds",
      { templates: [template], recipes: [{ ...template, path: "recipes/starter" }] },
    ],
    ["a recipe basename that differs from its ID", { recipes: [{ ...recipe, path: "recipes/other" }] }],
    ["an invalid ID", { templates: [{ ...template, id: "starter/other" }] }],
    ["a blank summary", { templates: [{ ...template, summary: " " }] }],
    ["an oversized summary", { templates: [{ ...template, summary: "a".repeat(513) }] }],
    ["a multiline summary", { templates: [{ ...template, summary: "First line\nSecond line" }] }],
    ["an extra declaration field", { recipes: [{ ...recipe, entry: "./invalid.js" }] }],
    ["a module in a template declaration", { templates: [{ ...template, module: "entry.js" }] }],
    ["an executable contribution key", { templateSteps: [{ id: "exec", module: "./invalid.js" }] }],
  ])("rejects %s", async (_label, contributes) => {
    await getContractFailure(packageJson(contributes));
  });

  test.each(["2demo", "mysql--demo", "demo-"])("rejects unrepresentable source id %s", async (id) => {
    const failure = await getContractFailure(packageJson({ templates: [template, { ...template, id }] }));
    expect(failure.assertion).toContain("landoPlugin.contributes.templates[1].id");
  });

  test("keeps authored fields out of contract failures", async () => {
    const marker = "synthetic-sensitive-value";
    const failure = await getContractFailure(
      packageJson({ templates: [{ ...template, [marker]: `./${marker}.js` }] }),
    );
    expect(failure.message).not.toContain(marker);
    expect(failure.assertion).not.toContain(marker);
    expect(JSON.stringify(failure.details) ?? "").not.toContain(marker);
  });

  test.each(["templates", "recipes"] as const)("keeps %s outside the strict runtime manifest", (key) => {
    const contributes = { [key]: [key === "templates" ? template : recipe] };
    const manifest = { ...identity, api: 4 };
    const decode = Schema.decodeUnknownResult(PluginManifest);
    const options = { onExcessProperty: "error" } as const;
    expect(Result.isSuccess(decode(manifest, options))).toBe(true);
    expect(Result.isFailure(decode({ ...manifest, contributes }, options))).toBe(true);
  });
});

describe("decodeTemplateDataPackage", () => {
  test("projects identity, flags and inert declarations", async () => {
    const fixture = packageJson({ templates: [template] });
    const decoded = await Effect.runPromise(decodeTemplateDataPackage(fixture));
    expect(decoded).toEqual({
      ...identity,
      enabled: true,
      bundled: false,
      dataOnly: true,
      contributions: [
        {
          ...template,
          kind: "template",
          pluginName: identity.name,
          version: identity.version,
          locator: "plugin:@fixture/catalog/starter",
        },
      ],
    });
  });

  test.each([
    ["entry", { entry: "./synthetic.js" }],
    ["subscribers", { subscribers: [] }],
    ["app features", { contributes: { templates: [template], appFeatures: ["synthetic"] } }],
  ] as const)("marks manifests with %s as mixed and keeps authored flags", async (_label, fields) => {
    const fixture = packageJson({ templates: [template] });
    const decoded = await Effect.runPromise(
      decodeTemplateDataPackage({
        ...fixture,
        landoPlugin: { ...fixture.landoPlugin, ...fields, enabled: false, bundled: true },
      }),
    );
    expect(decoded.enabled).toBe(false);
    expect(decoded.bundled).toBe(true);
    expect(decoded.dataOnly).toBe(false);
    expect(decoded).not.toHaveProperty("entry");
    expect(decoded).not.toHaveProperty("subscribers");
  });
});
