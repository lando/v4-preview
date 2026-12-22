import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { MEAN_PACKAGE_JSON_TEMPLATE, MEAN_SERVER_JS } from "../../src/recipes/builtin/mean/scaffold.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: meanDecomposer,
  defaults: meanDefaults,
  producer: meanProducer,
  snapshot: meanSnapshot,
  contentDigest: MEAN_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("mean");

import { bundledRecipeContentSource } from "../../src/recipes/builtin/scaffold-assets.ts";
import { recipeAssetDigest } from "../../src/recipes/builtin/snapshot-asset.ts";
import { renderRecipeTemplate } from "../_support/render-recipe-template.ts";

const defaults = { ...meanDefaults };
const validInput: RecipeDecomposeInput = { producer: meanProducer, options: defaults, secrets: {} };
const decomposer = meanDecomposer({ redactor: createStandaloneRedactor("secrets") });
const decompose = (options: RecipeDecomposeInput["options"]) =>
  Effect.runSync(decomposer.decompose({ producer: meanProducer, options, secrets: {} }));
const liveAuthoringOf = (options: RecipeDecomposeInput["options"]) => {
  const { recipe: _recipe, ...authoring } = decompose(options).fragment;
  return authoring;
};
const authoringOf = (options: Parameters<typeof liveAuthoringOf>[0]) => {
  const { recipe: _recipe, ...authoring } = selectedFragment(decompose(options).fragment);
  return authoring;
};

describe("mean decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "mean",
        factory: meanDecomposer,
        producer: meanProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, redis: "true" } },
        missingRecipeInput: { ...validInput, producer: { ...meanProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    const result = decompose(defaults);
    const provenance = { id: "mean", version: "0.1.0", producer: meanProducer, options: defaults };
    expect(result.provenance).toEqual(provenance);
    expect(selectedFragment(result.fragment)).toEqual({
      runtime: 4,
      primary: "api",
      recipe: provenance,
      services: {
        api: {
          type: "node:{{ recipe.node }}",
          port: 3000,
          command: [":node-install-run", "start"],
          environment: {
            MONGO_URL:
              "mongodb://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}?authSource=admin",
          },
          depends_on: ["database"],
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
        },
        database: { type: "mongodb" },
      },
      tooling: {
        node: {
          service: "api",
          description: "Run Node inside the api service.",
          cmds: ["node"],
          wrapper: true,
        },
      },
    });
  });

  test("appends the cache when nondefault options enable Redis", () => {
    const services = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
      authoringOf({ node: "22", redis: true }).services,
    );
    expect(services.api).toMatchObject({
      environment: { REDIS_URL: "redis://cache:6379" },
      depends_on: ["database", "cache"],
    });
    expect(services.cache).toMatchObject({ type: "redis" });
    expect(Object.keys(services)).toEqual(["api", "database", "cache"]);
  });

  test.each([
    { options: { ...defaults, node: "18" }, path: "options.node" },
    { options: { ...defaults, node: 22 }, path: "options.node" },
    { options: { ...defaults, redis: "true" }, path: "options.redis" },
    { options: { ...defaults, redis: "yes" }, path: "options.redis" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(decomposer.decompose({ producer: meanProducer, options, secrets: {} })),
    );
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure.reason).toBe("option-type");
      expect(failure.failure.path).toBe(path);
      expect(failure.failure.remediation).toBeString();
    }
  });

  test("publishes the auxiliary inventory with declared files and messages", () => {
    expect(manifest.files).toEqual([
      { src: "templates/package.json.tmpl", dest: "package.json" },
      { src: "templates/server.js.tmpl", dest: "server.js" },
    ]);
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([
      { dest: "package.json", digest: recipeAssetDigest(MEAN_PACKAGE_JSON_TEMPLATE) },
      { dest: "server.js", digest: recipeAssetDigest(MEAN_SERVER_JS) },
    ]);
    expect(recipeAssetDigest(MEAN_PACKAGE_JSON_TEMPLATE)).toBe(
      "sha256:494be86d9ac5c547086e9ad5a231f926852ada98db9dcd88412765bf0ca92cdb",
    );
    expect(recipeAssetDigest(MEAN_SERVER_JS)).toBe(
      "sha256:c74f85eb2a02be9025f4b79b12c28e0b98f94f0e6540e8107302a7c2f9950ae3",
    );
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(MEAN_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(meanSnapshot);
    expect(meanSnapshot.identity.contentDigest).toBe(MEAN_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
    expect(MEAN_CONTENT_DIGEST).toBe(meanSnapshot.identity.contentDigest);
  });

  test.each([defaults, { node: "22", redis: false }, { node: "lts", redis: true }])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(meanSnapshot, options))).toEqual(
        liveAuthoringOf(options),
      );
    },
  );

  test("preserves neutral scaffold bytes when rendering the probe app", async () => {
    const source = bundledRecipeContentSource("mean");
    const packageJson = await source({ src: "templates/package.json", dest: "package.json" });
    expect(packageJson).toBe(MEAN_PACKAGE_JSON_TEMPLATE);
    if (packageJson === undefined) throw new Error("Missing package scaffold");
    expect(await renderRecipeTemplate(packageJson, "probe")).toBe(
      MEAN_PACKAGE_JSON_TEMPLATE.replaceAll("{{ app.name }}", "probe"),
    );
    expect(await source({ src: "templates/server.js", dest: "server.js" })).toBe(MEAN_SERVER_JS);
  });
});
