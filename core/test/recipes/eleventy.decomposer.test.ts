import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { ELEVENTY_PACKAGE_JSON_TEMPLATE } from "../../src/recipes/builtin/eleventy/scaffold.ts";
import { recipeAssetDigest } from "../../src/recipes/builtin/snapshot-asset.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: eleventyDecomposer,
  defaults: eleventyDefaults,
  producer: eleventyProducer,
  snapshot: eleventySnapshot,
  contentDigest: ELEVENTY_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("eleventy");

const defaults = { ...eleventyDefaults };
const validInput: RecipeDecomposeInput = { producer: eleventyProducer, options: defaults, secrets: {} };
const decomposer = eleventyDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: eleventyProducer, options, secrets: {} }));

const authoringOf = (options: Readonly<Record<string, RecipeOptionValue>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};

describe("eleventy decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "eleventy",
        factory: eleventyDecomposer,
        producer: eleventyProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { database: "postgres" } },
        missingRecipeInput: { ...validInput, producer: { ...eleventyProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment for the recipe's only option set", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "eleventy",
      version: "0.1.0",
      producer: eleventyProducer,
      options: {},
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      primary: "builder",
      services: {
        builder: {
          type: "node:lts",
          command: [":node-install-run", "start"],
          port: 8080,
        },
        web: {
          type: "static:nginx",
          appMount: { target: "/app" },
          webroot: "_site",
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
        },
      },
      tooling: {
        eleventy: {
          service: "builder",
          description: "Run the Eleventy CLI inside the builder service.",
          cmd: [":node-local", "eleventy"],
          wrapper: true,
        },
      },
    });
    expect<unknown>(result.fragment).toEqual({
      runtime: 4,
      recipe: result.provenance,
      ...authoringOf(defaults),
    });
  });

  test("accepts the app-name answer the translator forwards and omits it from provenance", () => {
    const result = decompose({ name: "probe" });
    expect(result.provenance.options).toEqual({});
    expect(authoringOf({ name: "probe" })).toEqual(authoringOf(defaults));
  });

  test.each([{ celery: true }, { database: "mysql" }, { php: "8.3" }])(
    "rejects an undeclared option key when input is %j",
    (options) => {
      const failure = Effect.runSync(
        Effect.result(decomposer.decompose({ producer: eleventyProducer, options, secrets: {} })),
      );
      expect(Result.isFailure(failure)).toBe(true);
      if (Result.isFailure(failure)) {
        expect(failure.failure.reason).toBe("option-type");
        expect(failure.failure.path).toBe(`options.${Object.keys(options)[0] ?? ""}`);
        expect(failure.failure.remediation).toContain("declares no options");
      }
    },
  );

  test("publishes the package.json auxiliary asset alongside declared files and postInit", () => {
    expect(manifest.files).toEqual([
      { src: "templates/package.json.tmpl", dest: "package.json", template: true },
    ]);
    expect(manifest.postInit).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([
      { dest: "package.json", digest: recipeAssetDigest(ELEVENTY_PACKAGE_JSON_TEMPLATE), template: true },
    ]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(ELEVENTY_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(eleventySnapshot);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test("renders the same authoring data from the snapshot", () => {
    expect(Result.getOrThrow(renderRecipeSnapshot(eleventySnapshot, defaults))).toEqual(
      authoringOf(defaults),
    );
  });
});
