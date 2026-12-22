import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { NEXTJS_SCAFFOLD_COMMAND } from "../../src/recipes/builtin/nextjs/scaffold-command.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: nextjsDecomposer,
  defaults: nextjsDefaults,
  producer: nextjsProducer,
  snapshot: nextjsSnapshot,
  contentDigest: NEXTJS_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("nextjs");

const defaults = { ...nextjsDefaults };
const alternatives = { node: "22", database: "mariadb", auth: "clerk" };
const noDatabase = { ...defaults, database: "none" };
const validInput: RecipeDecomposeInput = { producer: nextjsProducer, options: defaults, secrets: {} };
const decomposer = nextjsDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: nextjsProducer, options, secrets: {} }));

const liveAuthoringOf = (options: Readonly<Record<string, RecipeOptionValue>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};
const authoringOf = (options: Parameters<typeof liveAuthoringOf>[0]) => {
  const { recipe: _recipe, ...authoring } = selectedFragment(decompose(options).fragment);
  return authoring;
};

describe("nextjs decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "nextjs",
        factory: nextjsDecomposer,
        producer: nextjsProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, auth: 22 } },
        missingRecipeInput: { ...validInput, producer: { ...nextjsProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "nextjs",
      version: "0.1.0",
      producer: nextjsProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      services: {
        web: {
          type: "node:{{ recipe.node }}",
          port: 3000,
          environment: { NEXTAUTH_PROVIDER: "{{ recipe.auth }}" },
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
          depends_on: ["database"],
        },
        database: { type: "{{ recipe.database }}" },
      },
      tooling: {
        next: {
          service: "web",
          description: "Run the Next.js CLI inside the web service.",
          cmd: [":node-local", "next"],
          wrapper: true,
        },
        "nextjs-scaffold": {
          service: "web",
          description: "Scaffold a Next.js app and install dependencies in the mounted app root.",
          arguments: false,
          cmd: NEXTJS_SCAFFOLD_COMMAND,
        },
      },
    });
    expect<unknown>(selectedFragment(result.fragment)).toEqual({
      runtime: 4,
      recipe: result.provenance,
      ...authoringOf(defaults),
    });
  });

  test("drops the database service and dependency when the database is none", () => {
    const authoring = Schema.decodeUnknownSync(
      Schema.Struct({ services: Schema.Record(Schema.String, Schema.Unknown) }),
    )(authoringOf(noDatabase));
    expect(Object.keys(authoring.services)).toEqual(["web"]);
    const web = Schema.decodeUnknownSync(Schema.Struct({ depends_on: Schema.optionalKey(Schema.Unknown) }))(
      authoring.services.web,
    );
    expect(web.depends_on).toBeUndefined();
  });

  test("preserves authoring data when only Node and auth tokens vary", () => {
    expect(authoringOf({ ...defaults, node: "22", auth: "nextauth" })).toEqual(authoringOf(defaults));
  });

  test("tolerates the app-name answer the translator forwards alongside declared options", () => {
    const result = decompose({ ...defaults, name: "probe" });
    expect(result.provenance.options).toEqual(defaults);
    expect(authoringOf({ ...defaults, name: "probe" })).toEqual(authoringOf(defaults));
  });

  test.each([
    { options: { ...defaults, node: 22 }, path: "options.node" },
    { options: { ...defaults, node: "18" }, path: "options.node" },
    { options: { ...defaults, database: "mysql" }, path: "options.database" },
    { options: { ...defaults, auth: "auth0" }, path: "options.auth" },
    { options: { ...defaults, auth: true }, path: "options.auth" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(decomposer.decompose({ producer: nextjsProducer, options, secrets: {} })),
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
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(NEXTJS_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(nextjsSnapshot);
    expect(nextjsSnapshot.identity.contentDigest).toBe(NEXTJS_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, alternatives, noDatabase])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(nextjsSnapshot, options))).toEqual(
        liveAuthoringOf(options),
      );
    },
  );
});
