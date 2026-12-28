import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput, RecipeOptionValue } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";
import { expectResolvedSnapshot, loadWithLocalRecipe } from "../_support/recipe-output.ts";

const {
  decomposer: djangoDecomposer,
  defaults: djangoDefaults,
  producer: djangoProducer,
  snapshot: djangoSnapshot,
  contentDigest: DJANGO_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("django");

const defaults = { ...djangoDefaults };
const withWorker = { celery: true };
const validInput: RecipeDecomposeInput = { producer: djangoProducer, options: defaults, secrets: {} };
const decomposer = djangoDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, RecipeOptionValue>>) =>
  Effect.runSync(decomposer.decompose({ producer: djangoProducer, options, secrets: {} }));

const authoringOf = (options: Parameters<typeof decompose>[0]) => {
  const { recipe: _recipe, ...authoring } = selectedFragment(decompose(options).fragment);
  return authoring;
};

describe("django decomposition", () => {
  test("a local layer can customize web's shared settings and the worker's command", async () => {
    const merged = await loadWithLocalRecipe(
      "django",
      { ...withWorker, database: "sqlite" },
      `services:
  web:
    environment:
      DJANGO_SETTINGS_MODULE: project.web_settings
      DATABASE_URL: sqlite:////app/web.sqlite3
  worker:
    command: celery -A project worker
`,
    );
    expect(merged).toMatchObject({
      services: {
        web: {
          environment: {
            DJANGO_SETTINGS_MODULE: "project.web_settings",
            DATABASE_URL: "sqlite:////app/web.sqlite3",
          },
        },
        worker: { from: "web", command: "celery -A project worker" },
      },
    });
  });

  test("locates a worker-only environment override in the local layer", async () => {
    await expect(
      loadWithLocalRecipe(
        "django",
        withWorker,
        "services:\n  worker:\n    environment:\n      DJANGO_SETTINGS_MODULE: project.worker_settings\n",
      ),
    ).rejects.toMatchObject({
      issues: [
        {
          path: ["services", "worker", "environment"],
          reason: "derived-service.override",
          source: { layer: "local" },
        },
      ],
    });
  });

  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "django",
        factory: djangoDecomposer,
        producer: djangoProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { celery: "yes" } },
        missingRecipeInput: { ...validInput, producer: { ...djangoProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "django",
      version: "0.1.0",
      producer: djangoProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      lando: "^4",
      services: {
        web: {
          type: "python:3.12",
          framework: "django",
          port: 8000,
          environment: {
            DATABASE_URL: "{{ services.database.connectionUrl }}",
            REDIS_URL: "{{ services.cache.connectionUrl }}",
          },
          depends_on: ["cache", "database"],
          routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
        },
        database: { type: "postgres" },
        cache: { type: "redis" },
      },
      tooling: {
        django: {
          service: "web",
          description: "Run the Django management script inside the web service.",
          cmds: ["python manage.py"],
          wrapper: true,
        },
        pip: {
          service: "web",
          description: expect.any(String),
          cmds: ["python -m pip"],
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

  test("adds the Celery worker service at decomposition time when the option is enabled", () => {
    const authoring = Schema.decodeUnknownSync(
      Schema.Struct({ services: Schema.Record(Schema.String, Schema.Unknown) }),
    )(authoringOf(withWorker));
    expect(Object.keys(authoring.services).sort()).toEqual(["cache", "database", "web", "worker"]);
    expect<unknown>(authoring.services.worker).toEqual({
      from: "web",
      command: "celery -A config worker --loglevel=info",
      restart: "unless-stopped",
    });
  });

  test.each([defaults, withWorker])(
    "injects datastore connection environment without DJANGO_SETTINGS_MODULE when options are %j",
    (options) => {
      // Given the Celery option, when the recipe is decomposed.
      const result = decompose(options);
      const environment = {
        DATABASE_URL: "{{ services.database.connectionUrl }}",
        REDIS_URL: "{{ services.cache.connectionUrl }}",
      };
      expect(selectedFragment(result.fragment)).toMatchObject({
        services: {
          web: { environment },
          ...(options.celery ? { worker: { from: "web" } } : {}),
        },
      });
    },
  );

  test("tolerates the app-name answer the translator forwards alongside declared options", () => {
    const result = decompose({ ...defaults, name: "probe" });
    expect(result.provenance.options).toEqual(defaults);
    expect(authoringOf({ ...defaults, name: "probe" })).toEqual(authoringOf(defaults));
  });

  test.each([
    { options: { celery: "true" }, path: "options.celery" },
    { options: { celery: 1 }, path: "options.celery" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(decomposer.decompose({ producer: djangoProducer, options, secrets: {} })),
    );
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure.reason).toBe("option-type");
      expect(failure.failure.path).toBe(path);
      expect(failure.failure.remediation).toBe("Supply true or false.");
    }
  });

  test("publishes an explicit empty auxiliary inventory with declared files and messages", () => {
    expect(manifest.files).toEqual([]);
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(DJANGO_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(djangoSnapshot);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, withWorker, { database: "sqlite" }, { database: "sqlite", celery: true }])(
    "resolves the snapshot and generated app identically for %j",
    (options) => expectResolvedSnapshot(djangoSnapshot, options, decompose(options)),
  );
});
