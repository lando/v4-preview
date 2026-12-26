import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { mysqlDatabases } from "../../src/recipes/builtin/source-database.ts";
import { DEFAULT_PHP_VERSION, createProjectTool } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: laravelDecomposer,
  producer: laravelProducer,
  snapshot: laravelSnapshot,
  manifest,
} = bundledRecipe("laravel");

const defaults = {
  php: DEFAULT_PHP_VERSION,
  database: "mariadb:11.4",
  composer: "2",
  webroot: "public",
  redis: false,
  worker: false,
  scheduler: false,
};
const alternate = {
  php: "8.1",
  database: "postgres:16",
  composer: "2.7.7",
  webroot: "/app/web",
  redis: true,
  worker: true,
  scheduler: true,
};
const validInput: RecipeDecomposeInput = { producer: laravelProducer, options: defaults, secrets: {} };
const decomposer = laravelDecomposer({ redactor: createStandaloneRedactor("secrets") });
const expected = {
  lando: "^4",
  primary: "appserver",
  services: {
    appserver: {
      type: "php:{{ recipe.php }}",
      uploadDirs: ["storage"],
      webroot: "{{ recipe.webroot }}",
      composer: "{{ recipe.composer }}",
      allowOverride: true,
      port: 80,
      depends_on: ["database"],
      dotenv: {
        seed: ".env.example",
        values: {
          DB_CONNECTION: '{{ startsWith(recipe.database, "postgres:") ? "pgsql" : "mysql" }}',
          DB_HOST: "database",
          DB_PORT: "{{ services.database.port }}",
          DB_DATABASE: "{{ services.database.creds.database }}",
          DB_USERNAME: "{{ services.database.creds.user }}",
        },
      },
      environment: { DB_PASSWORD: "{{ services.database.creds.password }}" },
      routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
    },
    database: { type: "{{ recipe.database }}" },
    node: { type: "node:22", endpoints: [] },
  },
  tooling: {
    artisan: {
      service: "appserver",
      description: "Run a Laravel Artisan command inside the appserver service.",
      cmd: [":php-local", "artisan"],
      wrapper: true,
    },
    "create-project": createProjectTool,
  },
};

const redisDotenv = {
  ...expected.services.appserver.dotenv,
  values: { ...expected.services.appserver.dotenv.values, REDIS_HOST: "cache" },
};

describe("Laravel deterministic decomposition", () => {
  test("satisfies the provider-free decomposer contract", async () => {
    // Given valid, mistyped, and missing-recipe inputs; when the contract runs; then every assertion holds.
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "laravel",
        factory: laravelDecomposer,
        producer: laravelProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...laravelProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when defaults are supplied", () => {
    // Given defaults; when decomposed; then name is absent and provenance is retained exactly.
    const result = Effect.runSync(decomposer.decompose(validInput));
    const provenance = { id: "laravel", version: "0.1.0", producer: laravelProducer, options: defaults };
    expect<unknown>({ ...result, fragment: selectedFragment(result.fragment) }).toEqual({
      fragment: { ...expected, recipe: provenance },
      provenance,
    });
  });

  test("includes the CLI queue worker and a Redis client for both PHP services with non-default options", () => {
    // Given alternate options; when decomposed; then both PHP services share host vendor.
    const { fragment, provenance } = Effect.runSync(
      decomposer.decompose({ ...validInput, options: alternate }),
    );
    expect<unknown>(selectedFragment(fragment)).toEqual({
      ...expected,
      recipe: provenance,
      services: {
        ...expected.services,
        appserver: {
          ...expected.services.appserver,
          depends_on: ["database", "cache"],
          extensions: ["redis"],
          dotenv: redisDotenv,
          schedule: [
            {
              name: "laravel-scheduler",
              every: "* * * * *",
              run: ["php", "/app/artisan", "schedule:run"],
              user: "www-data",
            },
          ],
        },
        worker: {
          type: "php:{{ recipe.php }}",
          via: "cli",
          command: "php artisan queue:work",
          restart: "unless-stopped",
          depends_on: ["database", "cache"],
          extensions: ["redis"],
          dotenv: redisDotenv,
          environment: { DB_PASSWORD: "{{ services.database.creds.password }}" },
        },
        cache: { type: "redis" },
      },
    });
    expect(provenance.options).toEqual(alternate);
  });

  test("adds the scheduler job when enabled", () => {
    // Given the scheduler answer; when decomposed; then appserver runs the job as the web user.
    const { fragment } = Effect.runSync(
      decomposer.decompose({ ...validInput, options: { ...defaults, scheduler: true } }),
    );
    expect<unknown>(selectedFragment(fragment)).toMatchObject({
      services: {
        appserver: {
          schedule: [
            {
              name: "laravel-scheduler",
              every: "* * * * *",
              run: ["php", "/app/artisan", "schedule:run"],
              user: "www-data",
            },
          ],
        },
      },
    });
  });

  test.each([
    [false, undefined],
    [true, ["cache"]],
  ])("with SQLite and redis %p, the PHP services depend on %j", (redis, dependsOn) => {
    const { fragment } = Effect.runSync(
      decomposer.decompose({
        ...validInput,
        options: { ...defaults, database: "sqlite", worker: true, redis },
      }),
    );
    const { services } = selectedFragment(fragment) as {
      services: Record<string, { depends_on?: ReadonlyArray<string> }>;
    };
    expect([services.appserver?.depends_on, services.worker?.depends_on]).toEqual([dependsOn, dependsOn]);
    expect(Object.keys(services).sort()).toEqual([
      "appserver",
      ...(redis ? ["cache"] : []),
      "node",
      "worker",
    ]);
  });

  test("gives a MariaDB queue worker the same database settings as the appserver", () => {
    const { fragment } = Effect.runSync(
      decomposer.decompose({
        ...validInput,
        options: { ...defaults, worker: true },
      }),
    );
    expect(selectedFragment(fragment)).toMatchObject({
      services: {
        appserver: {
          dotenv: expected.services.appserver.dotenv,
          environment: expected.services.appserver.environment,
        },
        worker: {
          dotenv: expected.services.appserver.dotenv,
          environment: expected.services.appserver.environment,
        },
      },
    });
  });

  test.each([
    ["php", 83],
    ["php", "9.0"],
    ["database", false],
    ["database", "mysql:5.7"],
    ["composer", 2],
    ["composer", "3"],
    ["composer", "false"],
    ["webroot", false],
    ["webroot", ""],
    ["webroot", "/app/unsafe path"],
    ["redis", "true"],
    ["worker", "true"],
    ["scheduler", "true"],
  ] as const)("rejects invalid %s option %p with its typed path", (name, value) => {
    // Given one invalid option; when decomposed; then failure identifies that option without echoing it.
    const error = Effect.runSync(
      Effect.flip(decomposer.decompose({ ...validInput, options: { ...defaults, [name]: value } })),
    );
    expect(error).toMatchObject({
      _tag: "RecipeDecomposeError",
      reason: "option-type",
      path: `options.${name}`,
    });
  });

  test("publishes a complete, digest-consistent migratable snapshot", async () => {
    // Given published YAML; when decoded; then its declarative inventory and identity agree.
    expect(manifest.files).toEqual([]);
    expect(manifest.messages).toEqual([
      {
        text: "Run 'lando start' inside the new app directory to bring Laravel up. With a queue worker, run 'lando create-project laravel/laravel' before that start so the worker does not start before the code exists.",
      },
    ]);
    expect(manifest.snapshot).toEqual(laravelSnapshot);
    expect(manifest.snapshot?.assets).toEqual([]);
    expect(laravelSnapshot.defaults).toEqual(defaults);
    expect(laravelSnapshot.optionTypes).toEqual({
      php: { kind: "enum", values: ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"] },
      database: {
        kind: "enum",
        values: [
          "mariadb:11.4",
          "mariadb:11.8",
          "mariadb:10.11",
          "postgres:18",
          "postgres:19",
          "postgres:17",
          "postgres:16",
          "postgres:15",
          "sqlite",
          ...mysqlDatabases,
        ],
      },
      composer: { kind: "enum", values: ["2", "2.7.7"] },
      webroot: { kind: "string", pattern: "^[A-Za-z0-9._/-]+$" },
      redis: { kind: "boolean" },
      worker: { kind: "boolean" },
      scheduler: { kind: "boolean" },
    });
    expect<unknown>(await recompiledBundledDigest(manifest)).toBe(laravelProducer.contentDigest);
    expect(laravelSnapshot.identity.recipeId).toBe(manifest.id);
    expect(laravelSnapshot.identity.manifestVersion).toBe(manifest.version);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([
    defaults,
    alternate,
    { ...defaults, database: "sqlite" },
    { ...alternate, database: "sqlite" },
    { ...defaults, scheduler: true },
  ])("snapshot agrees with decomposition for %j", (options) => {
    // Given each structural selection; when the inert snapshot renders; then it matches decomposition.
    const result = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    if (typeof result.fragment === "string") throw new TypeError("Expected an object fragment.");
    const { recipe: _recipe, ...fragment } = result.fragment;
    expect(Result.getOrThrow(renderRecipeSnapshot(laravelSnapshot, options))).toEqual(fragment);
  });
});
