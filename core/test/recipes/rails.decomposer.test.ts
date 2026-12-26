import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { RAILS_GEMFILE } from "../../src/recipes/builtin/rails/scaffold.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";
import { expectResolvedSnapshot, loadWithLocalRecipe } from "../_support/recipe-output.ts";

const {
  decomposer: railsDecomposer,
  defaults: railsDefaults,
  producer: railsProducer,
  snapshot: railsSnapshot,
  contentDigest: RAILS_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("rails");

import { bundledRecipeContentSource } from "../../src/recipes/builtin/scaffold-assets.ts";

const defaults = { ...railsDefaults };
const validInput: RecipeDecomposeInput = { producer: railsProducer, options: defaults, secrets: {} };
const decomposer = railsDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: railsProducer, options, secrets: {} }));

const authoringOf = (options: Parameters<typeof decompose>[0]) => {
  const { recipe: _recipe, ...authoring } = selectedFragment(decompose(options).fragment);
  return authoring;
};

describe("rails decomposition", () => {
  test("preserves authored settings when a local layer overrides the scaffold", async () => {
    const merged = await loadWithLocalRecipe(
      "rails",
      defaults,
      `services:
  web:
    webroot: static
    port: 3100
    environment:
      RAILS_ENV: test
      RAILS_LOG_TO_STDOUT: "false"
      PGHOST: custom-db
`,
    );
    expect(merged).toMatchObject({
      services: {
        web: {
          framework: "rails",
          webroot: "static",
          port: 3100,
          environment: {
            RAILS_ENV: "test",
            RAILS_LOG_TO_STDOUT: "false",
            PGHOST: "custom-db",
            PGPORT: "{{ services.database.port }}",
          },
        },
      },
    });
  });

  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "rails",
        factory: railsDecomposer,
        producer: railsProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ruby: "3.3" } },
        missingRecipeInput: { ...validInput, producer: { ...railsProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment for the default PostgreSQL choice", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "rails",
      version: "0.1.0",
      producer: railsProducer,
      options: { database: "postgres" },
    });
    expect(authoringOf(defaults)).toEqual({
      lando: "^4",
      services: {
        web: {
          type: "ruby:3.3",
          framework: "rails",
          webroot: "public",
          port: 3000,
          environment: {
            RAILS_LOG_TO_STDOUT: "true",
            PGHOST: "database",
            PGPORT: "{{ services.database.port }}",
            PGUSER: "{{ services.database.creds.user }}",
            PGPASSWORD: "{{ services.database.creds.password }}",
            REDIS_URL: "{{ services.cache.connectionUrl }}",
          },
          build: {
            artifact: [
              "apt-get update && apt-get install -y --no-install-recommends build-essential git libpq-dev libyaml-dev",
              "gem install rails --no-document",
            ],
          },
          depends_on: ["cache", "database"],
          routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
        },
        database: { type: "postgres", creds: { database: "app_development" } },
        cache: { type: "redis" },
      },
      tooling: {
        rails: {
          service: "web",
          description: "Run the Rails CLI inside the web service.",
          cmds: ["rails"],
          wrapper: true,
        },
        bundle: {
          service: "web",
          description: "Run Bundler inside the web service.",
          cmds: ["bundle"],
          wrapper: true,
        },
        rake: {
          service: "web",
          description: "Run Rake inside the web service.",
          cmd: [":ruby-local", "rake"],
          wrapper: true,
        },
      },
    });
    expect<unknown>(selectedFragment(result.fragment)).toEqual({
      lando: "^4",
      recipe: result.provenance,
      ...authoringOf(defaults),
    });
  });

  test("accepts the app-name answer the translator forwards and omits it from provenance", () => {
    const result = decompose({ name: "probe" });
    expect(result.provenance.options).toEqual({ database: "postgres" });
    expect(authoringOf({ name: "probe" })).toEqual(authoringOf(defaults));
  });

  test.each([{ ruby: "3.3" }, { database: "mysql" }, { composer: false }])(
    "rejects invalid options when input is %j",
    (options) => {
      const failure = Effect.runSync(
        Effect.result(decomposer.decompose({ producer: railsProducer, options, secrets: {} })),
      );
      expect(Result.isFailure(failure)).toBe(true);
      if (Result.isFailure(failure)) {
        expect(failure.failure.reason).toBe("option-type");
        expect(failure.failure.path).toBe(`options.${Object.keys(options)[0] ?? ""}`);
        expect(failure.failure.remediation).toBe(
          "database" in options
            ? "Supply one of the declared choices: postgres, sqlite."
            : "Supply only declared recipe options.",
        );
      }
    },
  );

  test("publishes the Gemfile auxiliary asset alongside declared files and messages", () => {
    expect(manifest.files).toEqual([{ src: "assets/Gemfile", dest: "Gemfile" }]);
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([
      {
        dest: "Gemfile",
        digest: `sha256:${new Bun.CryptoHasher("sha256").update(RAILS_GEMFILE, "utf8").digest("hex")}`,
      },
    ]);
  });

  test("hashes the Gemfile source the bundled content source supplies", async () => {
    expect(await bundledRecipeContentSource("rails")({ src: "templates/Gemfile", dest: "Gemfile" })).toBe(
      RAILS_GEMFILE,
    );
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(RAILS_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(railsSnapshot);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, { database: "sqlite" }])(
    "resolves the snapshot and generated app identically for %j",
    (options) => expectResolvedSnapshot(railsSnapshot, options, decompose(options)),
  );
});
