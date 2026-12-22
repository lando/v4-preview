import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { createProjectTool } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: joomlaDecomposer,
  defaults: joomlaDefaults,
  producer: joomlaProducer,
  snapshot: joomlaSnapshot,
  contentDigest: JOOMLA_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("joomla");

const defaults = { ...joomlaDefaults };
const alternatives = { php: "8.1", database: "mysql:8.0", composer: "2.7.7", webroot: "/app/public" };
const composerDisabled = { ...defaults, composer: false };
const validInput: RecipeDecomposeInput = { producer: joomlaProducer, options: defaults, secrets: {} };
const decomposer = joomlaDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, unknown>>) =>
  Effect.runSync(
    decomposer.decompose({ producer: joomlaProducer, options, secrets: {} } as RecipeDecomposeInput),
  );

const liveAuthoringOf = (options: Readonly<Record<string, unknown>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};
const authoringOf = (options: Parameters<typeof liveAuthoringOf>[0]) => {
  const { recipe: _recipe, ...authoring } = selectedFragment(decompose(options).fragment);
  return authoring;
};

describe("joomla decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "joomla",
        factory: joomlaDecomposer,
        producer: joomlaProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...joomlaProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "joomla",
      version: "0.1.0",
      producer: joomlaProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      primary: "appserver",
      services: {
        appserver: {
          type: "php:{{ recipe.php }}",
          uploadDirs: ["images"],
          webroot: "{{ recipe.webroot }}",
          composer: "{{ recipe.composer }}",
          allowOverride: true,
          port: 80,
          depends_on: ["database"],
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
        },
        database: { type: "{{ recipe.database }}" },
      },
      tooling: {
        joomla: {
          service: "appserver",
          description: "Run the Joomla CLI inside the appserver service.",
          cmd: [":php-local", "cli/joomla.php"],
          wrapper: true,
        },
        composer: {
          service: "appserver",
          description: "Run Composer inside the appserver service.",
          cmds: ["composer"],
          wrapper: true,
        },
        "create-project": createProjectTool,
        php: {
          service: "appserver",
          description: "Run the PHP CLI inside the appserver service.",
          cmds: ["php"],
          wrapper: true,
        },
      },
    });
  });

  test("drops Composer tooling when a nondefault option disables Composer", () => {
    const authoring = authoringOf(composerDisabled) as {
      services: { appserver: { composer: unknown } };
      tooling: Record<string, unknown>;
    };
    expect(authoring.services.appserver.composer).toBe("{{ recipe.composer }}");
    expect(decompose(composerDisabled).provenance.options.composer).toBe(false);
    expect(Object.keys(authoring.tooling).sort()).toEqual(["joomla", "php"]);
  });

  test.each([
    { options: { ...defaults, php: 83 }, path: "options.php" },
    { options: { ...defaults, php: "5.6" }, path: "options.php" },
    { options: { ...defaults, database: "sqlite" }, path: "options.database" },
    { options: { ...defaults, composer: true }, path: "options.composer" },
    { options: { ...defaults, webroot: "unsafe path" }, path: "options.webroot" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(
        decomposer.decompose({ producer: joomlaProducer, options, secrets: {} } as RecipeDecomposeInput),
      ),
    );
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure.reason).toBe("option-type");
      expect(failure.failure.path).toBe(path);
      expect(failure.failure.remediation).toBeString();
    }
  });

  test("publishes an explicit empty auxiliary inventory with declared files and messages", () => {
    expect(manifest.files).toEqual([]);
    expect(manifest.messages).toHaveLength(2);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(JOOMLA_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(joomlaSnapshot);
    expect(joomlaSnapshot.identity.contentDigest).toBe(JOOMLA_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, alternatives, composerDisabled])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(joomlaSnapshot, options))).toEqual(
        liveAuthoringOf(options),
      );
    },
  );
});
