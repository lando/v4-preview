import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { HUGO_BUILD_ARTIFACT } from "../../src/recipes/builtin/hugo/install.ts";
import { HUGO_SCAFFOLD } from "../../src/recipes/builtin/hugo/scaffold.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: hugoDecomposer,
  defaults: hugoDefaults,
  producer: hugoProducer,
  snapshot: hugoSnapshot,
  contentDigest: HUGO_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("hugo");

import { recipeAssetDigest } from "../../src/recipes/builtin/snapshot-asset.ts";

const defaults = { ...hugoDefaults };
const validInput: RecipeDecomposeInput = { producer: hugoProducer, options: defaults, secrets: {} };
const decomposer = hugoDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: hugoProducer, options, secrets: {} }));

const authoringOf = (options: Readonly<Record<string, RecipeOptionValue>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};

describe("hugo decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "hugo",
        factory: hugoDecomposer,
        producer: hugoProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { database: "postgres" } },
        missingRecipeInput: { ...validInput, producer: { ...hugoProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment for the recipe's only option set", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "hugo",
      version: "0.1.0",
      producer: hugoProducer,
      options: {},
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      primary: "builder",
      services: {
        builder: {
          type: "node:lts",
          build: { artifact: [...HUGO_BUILD_ARTIFACT] },
          command: "hugo server --bind 0.0.0.0 --port {{ service.port }}",
          port: 1313,
        },
        web: {
          type: "static:nginx",
          appMount: { target: "/app" },
          webroot: "public",
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
        },
      },
      tooling: {
        hugo: {
          service: "builder",
          description: "Run the Hugo CLI inside the builder service.",
          cmds: ["hugo"],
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
        Effect.result(decomposer.decompose({ producer: hugoProducer, options, secrets: {} })),
      );
      expect(Result.isFailure(failure)).toBe(true);
      if (Result.isFailure(failure)) {
        expect(failure.failure.reason).toBe("option-type");
        expect(failure.failure.path).toBe(`options.${Object.keys(options)[0] ?? ""}`);
        expect(failure.failure.remediation).toContain("declares no options");
      }
    },
  );

  test("publishes the site scaffold inventory with declared files and postInit", () => {
    expect(manifest.files).toEqual([
      ...Object.keys(HUGO_SCAFFOLD).map((dest) => ({
        src: `assets/${dest}`,
        dest,
        template: dest === "hugo.toml",
      })),
    ]);
    expect(manifest.postInit).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual(
      Object.entries(HUGO_SCAFFOLD)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([dest, content]) => ({
          dest,
          digest: recipeAssetDigest(content),
          template: dest === "hugo.toml",
        })),
    );
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(HUGO_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(hugoSnapshot);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test("renders the same authoring data from the snapshot", () => {
    expect(Result.getOrThrow(renderRecipeSnapshot(hugoSnapshot, defaults))).toEqual(authoringOf(defaults));
  });
});
