import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: jekyllDecomposer,
  defaults: jekyllDefaults,
  producer: jekyllProducer,
  snapshot: jekyllSnapshot,
  contentDigest: JEKYLL_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("jekyll");

const defaults = { ...jekyllDefaults };
const validInput: RecipeDecomposeInput = { producer: jekyllProducer, options: defaults, secrets: {} };
const decomposer = jekyllDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: jekyllProducer, options, secrets: {} }));

const authoringOf = (options: Readonly<Record<string, RecipeOptionValue>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};

describe("jekyll decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "jekyll",
        factory: jekyllDecomposer,
        producer: jekyllProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { database: "postgres" } },
        missingRecipeInput: { ...validInput, producer: { ...jekyllProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment for the recipe's only option set", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "jekyll",
      version: "0.1.0",
      producer: jekyllProducer,
      options: {},
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      primary: "builder",
      services: {
        builder: {
          type: "ruby:3.3",
          framework: "none",
          build: {
            artifact: [
              "apt-get update && apt-get install -y --no-install-recommends build-essential libssl-dev zlib1g-dev",
            ],
          },
          command: "bundle exec jekyll serve --host 0.0.0.0 --port {{ service.port }}",
          port: 4000,
        },
        web: {
          type: "static:nginx",
          appMount: { target: "/app" },
          webroot: "_site",
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
        },
      },
      tooling: {
        jekyll: {
          service: "builder",
          description: "Run the Jekyll CLI inside the builder service.",
          cmds: ["bundle exec jekyll"],
          wrapper: true,
          whenStopped: "park",
        },
        bundle: {
          service: "builder",
          description: "Run Bundler inside the builder service.",
          cmds: ["bundle"],
          wrapper: true,
          whenStopped: "park",
        },
      },
    });
    expect<unknown>(result.fragment).toEqual({
      runtime: 4,
      recipe: result.provenance,
      ...authoringOf(defaults),
    });
  });

  test("installs native gem compiler and headers in the builder artifact when using defaults", () => {
    // Given the recipe's default options.
    // When the recipe is decomposed for initialization.
    const result = decompose(defaults);

    // Then native gem prerequisites are baked into the builder, not an app build step.
    expect(result.fragment).toMatchObject({
      services: {
        builder: {
          build: {
            artifact: [
              "apt-get update && apt-get install -y --no-install-recommends build-essential libssl-dev zlib1g-dev",
            ],
          },
        },
      },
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
        Effect.result(decomposer.decompose({ producer: jekyllProducer, options, secrets: {} })),
      );
      expect(Result.isFailure(failure)).toBe(true);
      if (Result.isFailure(failure)) {
        expect(failure.failure.reason).toBe("option-type");
        expect(failure.failure.path).toBe(`options.${Object.keys(options)[0] ?? ""}`);
        expect(failure.failure.remediation).toContain("declares no options");
      }
    },
  );

  test("publishes an explicit empty auxiliary inventory with declared files and messages", () => {
    expect(manifest.files).toEqual([]);
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(JEKYLL_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(jekyllSnapshot);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test("renders the same authoring data from the snapshot", () => {
    expect(Result.getOrThrow(renderRecipeSnapshot(jekyllSnapshot, defaults))).toEqual(authoringOf(defaults));
  });
});
