import { describe, expect, test } from "bun:test";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { createProjectTool } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: symfonyDecomposer,
  producer: symfonyProducer,
  snapshot: symfonySnapshot,
  manifest,
} = bundledRecipe("symfony");

const defaults = { php: "8.4", database: "postgres:16", composer: "2", webroot: "public" };
const alternate = { php: "8.1", database: "mariadb:11.4", composer: "2.7.7", webroot: "/app/web" };
const validInput: RecipeDecomposeInput = { producer: symfonyProducer, options: defaults, secrets: {} };
const decomposer = symfonyDecomposer({
  redactor: { redactString: (text) => text, redactPrefix: (text) => text, redactValue: (value) => value },
});
const expected = {
  runtime: 4,
  primary: "appserver",
  services: {
    appserver: {
      type: "php:{{ recipe.php }}",
      framework: "symfony",
      webroot: "{{ recipe.webroot }}",
      composer: "{{ recipe.composer }}",
      allowOverride: true,
      port: 80,
      environment: {
        DATABASE_URL:
          "postgresql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}?serverVersion=16&charset=utf8",
        REDIS_URL: "redis://cache:6379",
      },
      depends_on: ["database", "cache"],
      routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
    },
    database: { type: "{{ recipe.database }}" },
    cache: { type: "redis" },
  },
  tooling: {
    console: {
      service: "appserver",
      description: "Run the Symfony console inside the appserver service.",
      cmd: [":php-local", "bin/console"],
      wrapper: true,
    },
    composer: {
      service: "appserver",
      description: "Run Composer inside the appserver service.",
      cmds: ["composer"],
      wrapper: true,
    },
    "create-project": createProjectTool,
  },
} as const;

describe("symfony decomposition", () => {
  test("satisfies the provider-free decomposer contract when inputs are valid or invalid", async () => {
    // Given only the redactor port supplied by the contract harness.
    const harness = {
      name: "symfony",
      factory: symfonyDecomposer,
      producer: symfonyProducer,
      validInput,
      typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
      missingRecipeInput: { ...validInput, producer: { ...symfonyProducer, recipeId: "missing" } },
    };
    // When the provider-free contract runs, then all assertions succeed.
    await Effect.runPromise(runRecipeDecomposerContractSuite(harness));
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    // Given merged default options.
    // When decomposition runs without an Effect context.
    const result = Effect.runSync(decomposer.decompose(validInput));
    // Then provenance is retained and Composer tooling is present.
    const provenance = { id: "symfony", version: "0.1.0", producer: symfonyProducer, options: defaults };
    expect<unknown>(result).toEqual({ fragment: { ...expected, recipe: provenance }, provenance });
    if (typeof result.fragment === "string") throw new TypeError("Expected an object fragment.");
    const services = result.fragment.services;
    if (services === undefined || typeof services === "string" || "_tag" in services)
      throw new TypeError("Expected an object service map.");
    const appserver = services.appserver;
    if (appserver === undefined || typeof appserver === "string")
      throw new TypeError("Expected an object appserver service.");
    expect(Object.keys(appserver).sort()).toEqual(Object.keys(expected.services.appserver).sort());
  });

  test("returns the exact authoring fragment when non-default options are supplied", () => {
    // Given non-default persistable options.
    const options = alternate;
    // When decomposition runs.
    const result = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    // Then option values stay in provenance, not interpolated service fields.
    const provenance = { id: "symfony", version: "0.1.0", producer: symfonyProducer, options };
    expect<unknown>(result).toEqual({
      fragment: {
        ...expected,
        services: {
          ...expected.services,
          appserver: {
            ...expected.services.appserver,
            environment: {
              DATABASE_URL:
                "mysql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}?serverVersion=11.4.0-MariaDB&charset=utf8mb4",
              REDIS_URL: "redis://cache:6379",
            },
          },
        },
        recipe: provenance,
      },
      provenance,
    });
  });

  test.each([
    {
      database: "postgres:16",
      url: "postgresql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}?serverVersion=16&charset=utf8",
    },
    {
      database: "mariadb:11.4",
      url: "mysql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}?serverVersion=11.4.0-MariaDB&charset=utf8mb4",
    },
  ])("injects datastore connection environment when the database is $database", ({ database, url }) => {
    // Given the selected database, when the recipe is decomposed.
    const result = Effect.runSync(
      decomposer.decompose({ ...validInput, options: { ...defaults, database } }),
    );
    // Then the appserver receives the matching database URL and Redis URL.
    expect(result.fragment).toMatchObject({
      services: { appserver: { environment: { DATABASE_URL: url, REDIS_URL: "redis://cache:6379" } } },
    });
  });

  test("rejects composer=false because the published snapshot does not declare it", () => {
    // Given a Composer value the Symfony prompts never offer.
    const error = Effect.runSync(
      Effect.flip(decomposer.decompose({ ...validInput, options: { ...defaults, composer: "false" } })),
    );
    // Then the typed option path is reported without echoing the value.
    expect(error).toMatchObject({
      _tag: "RecipeDecomposeError",
      reason: "option-type",
      path: "options.composer",
    });
  });

  test("publishes exactly the declared file and post-init inventory", () => {
    // Given the published recipe YAML.
    // When decoded through the public manifest contract.
    // Then only the Landofile and the existing message are declared.
    expect<unknown>(manifest.files).toEqual([]);
    expect<unknown>(manifest.postInit).toEqual([
      { type: "message", text: "Run 'lando start' inside the new app directory to bring Symfony up." },
    ]);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot", async () => {
    // Given the schema-decoded published snapshot.
    // When its canonical content identity is recomputed.
    const digest = await recompiledBundledDigest(manifest);
    // Then identity and migratability agree with the manifest.
    expect<unknown>(digest).toBe(manifest.snapshot?.identity.contentDigest);
    expect(manifest.snapshot?.identity.recipeId).toBe(manifest.id);
    expect(manifest.snapshot?.identity.manifestVersion).toBe(manifest.version);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
    expect(manifest.snapshot).toEqual(symfonySnapshot);
  });

  test.each([defaults, alternate])("agrees with the snapshot when options are %j", (options) => {
    // Given the decomposed authoring data without provenance or app name.
    const result = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    if (typeof result.fragment === "string") throw new TypeError("Expected an object fragment.");
    const { recipe: _recipe, ...fragment } = result.fragment;
    // When the declarative snapshot renders once.
    const rendered = Result.getOrThrow(renderRecipeSnapshot(symfonySnapshot, options));
    // Then expression-shaped strings remain inert authoring data.
    expect<unknown>(rendered).toEqual(fragment);
  });
});
