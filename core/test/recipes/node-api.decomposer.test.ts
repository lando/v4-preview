import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: nodeApiDecomposer,
  defaults: nodeApiDefaults,
  producer: nodeApiProducer,
  snapshot: nodeApiSnapshot,
  contentDigest: NODE_API_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("node-api");

const defaults = { ...nodeApiDefaults };
const alternatives = { node: "22", framework: "hono", database: "postgres" };
const noDatabase = { ...defaults, database: "none" };
const validInput: RecipeDecomposeInput = { producer: nodeApiProducer, options: defaults, secrets: {} };
const decomposer = nodeApiDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: nodeApiProducer, options, secrets: {} }));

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

describe("node-api decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "node-api",
        factory: nodeApiDecomposer,
        producer: nodeApiProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, node: 22 } },
        missingRecipeInput: { ...validInput, producer: { ...nodeApiProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "node-api",
      version: "0.1.0",
      producer: nodeApiProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      primary: "api",
      services: {
        api: {
          type: "node:{{ recipe.node }}",
          port: 3000,
          environment: {
            API_FRAMEWORK: "{{ recipe.framework }}",
            DATABASE_URL:
              "postgresql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}",
          },
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
          depends_on: ["database"],
        },
        database: { type: "{{ recipe.database }}" },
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
    expect(Object.keys(authoring.services)).toEqual(["api"]);
    const api = Schema.decodeUnknownSync(Schema.Struct({ depends_on: Schema.optionalKey(Schema.Unknown) }))(
      authoring.services.api,
    );
    expect(api.depends_on).toBeUndefined();
    expect(authoring.services.api).toHaveProperty("environment", { API_FRAMEWORK: "{{ recipe.framework }}" });
  });

  test("preserves authoring data when only Node and framework tokens vary", () => {
    expect(authoringOf({ ...defaults, node: "22", framework: "hono" })).toEqual(authoringOf(defaults));
  });

  test.each([
    { options: { ...defaults, node: 22 }, path: "options.node" },
    { options: { ...defaults, node: "18" }, path: "options.node" },
    { options: { ...defaults, framework: "koa" }, path: "options.framework" },
    { options: { ...defaults, database: "mysql" }, path: "options.database" },
    { options: { ...defaults, database: true }, path: "options.database" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(decomposer.decompose({ producer: nodeApiProducer, options, secrets: {} })),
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
    expect(await recompiledBundledDigest(manifest)).toBe(NODE_API_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(nodeApiSnapshot);
    expect(nodeApiSnapshot.identity.contentDigest).toBe(NODE_API_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, alternatives, noDatabase])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(nodeApiSnapshot, options))).toEqual(
        liveAuthoringOf(options),
      );
    },
  );
});
