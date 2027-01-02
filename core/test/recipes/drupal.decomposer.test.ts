import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";
import { bundledSimpletestBaseUrl } from "../_support/drupal-testing.ts";
import { expectResolvedSnapshot } from "../_support/recipe-output.ts";

const {
  decomposer: drupalDecomposer,
  defaults: drupalDefaults,
  producer: drupalProducer,
  snapshot: drupalSnapshot,
  contentDigest: DRUPAL_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("drupal");

const defaults = { ...drupalDefaults };
const alternatives = {
  drupal: "11",
  php: "8.3",
  webserver: "nginx",
  database: "postgres:16",
  composer: "2.7.7",
  webroot: "/app/docroot",
};
const validInput: RecipeDecomposeInput = { producer: drupalProducer, options: defaults, secrets: {} };
const decomposer = drupalDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, unknown>>) =>
  Effect.runSync(
    decomposer.decompose({ producer: drupalProducer, options, secrets: {} } as RecipeDecomposeInput),
  );

const authoringOf = (options: Parameters<typeof decompose>[0]) => {
  const { recipe: _recipe, ...authoring } = selectedFragment(decompose(options).fragment);
  return authoring;
};

const scaffoldAppStep = {
  run: 'lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing={{ recipe.testing }}',
};

describe("drupal decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "drupal",
        factory: drupalDecomposer,
        producer: drupalProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...drupalProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact Apache authoring fragment when default options are supplied", () => {
    expect(decompose(defaults).provenance).toEqual({
      id: "drupal",
      version: "0.1.0",
      producer: drupalProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      lando: "^4",
      primary: "appserver",
      pages: { admin: "user/login" },
      services: {
        appserver: {
          type: "php:{{ recipe.php }}",
          webroot: "{{ recipe.webroot }}",
          composer: "{{ recipe.composer }}",
          allowOverride: true,
          uploadDirs: ["sites/*/files"],
          port: 80,
          depends_on: ["database"],
          build: { app: [scaffoldAppStep] },
          routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
        },
        database: { type: "{{ recipe.database }}" },
      },
      tooling: {
        drush: {
          service: "appserver",
          description: "Run Drush inside the appserver service.",
          cmd: [":drupal-local", "drush"],
          wrapper: true,
        },
        dr: {
          service: "appserver",
          description: "Run dr inside the appserver service.",
          cmd: [":drupal-local", "dr"],
          wrapper: true,
        },
        composer: {
          service: "appserver",
          description: "Run Composer inside the appserver service.",
          cmds: ["composer"],
          wrapper: true,
        },
        phpcs: {
          service: "appserver",
          cmd: [":drupal-local", "phpcs"],
          wrapper: true,
          description: "Run PHP_CodeSniffer inside the appserver service.",
        },
        phpcbf: {
          service: "appserver",
          cmd: [":drupal-local", "phpcbf"],
          wrapper: true,
          description: "Run phpcbf inside the appserver service.",
        },
        phpstan: {
          service: "appserver",
          cmd: [":drupal-local", "phpstan"],
          wrapper: true,
          description: "Run PHPStan inside the appserver service.",
        },
      },
    });
  });

  test("adds the nginx edge service when nondefault options select nginx", () => {
    const { primary, services: authoredServices } = authoringOf(alternatives);
    const services = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(authoredServices);
    expect(primary).toBe("appserver");
    expect(Object.keys(services).sort()).toEqual(["appserver", "database", "edge"]);
    expect(services.appserver).toEqual({
      type: "php:{{ recipe.php }}",
      via: "fpm",
      webroot: "{{ recipe.webroot }}",
      composer: "{{ recipe.composer }}",
      depends_on: ["database"],
      build: {
        app: [
          {
            run: 'lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing={{ recipe.testing }}',
          },
        ],
      },
    });
    expect(services.edge).toEqual({
      type: "nginx",
      backend: "appserver",
      webroot: "{{ recipe.webroot }}",
      uploadDirs: ["sites/*/files"],
      routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
    });
  });

  test("pins the chosen major and enables testing in the generated scaffold", async () => {
    const options = { ...alternatives, testing: true };
    const authoring = authoringOf(options) as {
      services: {
        appserver: {
          build: { app: ReadonlyArray<{ run: string; user?: string }> };
        };
        chrome: { type: string };
        edge: { type: string };
      };
      tooling: Record<string, unknown>;
    };
    expect(authoring.services.appserver.build.app).toEqual([
      { run: 'lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing={{ recipe.testing }}' },
    ]);
    expect(authoring.services.appserver.build.app).toHaveLength(1);
    expect(authoring.services.appserver.build.app[0]).not.toHaveProperty("user");
    expect(authoring.tooling["drupal-scaffold"]).toBeUndefined();
    expect(authoring.services.chrome.type).toBe("compose");
    expect(authoring.tooling.phpunit).toMatchObject({
      service: "appserver",
      user: "www-data",
      wrapper: true,
    });
    expect(await bundledSimpletestBaseUrl("drupal", options)).toBe("http://edge:80");
    expect(authoring.services.edge.type).toBe("nginx");
  });

  test("applies the same testing overlay for Drupal 12", async () => {
    const options = {
      ...defaults,
      drupal: "12",
      php: "8.5",
      webserver: "apache",
      testing: true,
    };
    const authoring = authoringOf(options) as {
      services: {
        appserver: {
          build: { app: ReadonlyArray<{ run: string }> };
          environment: { MINK_DRIVER_ARGS_WEBDRIVER: string };
        };
        chrome: { type: string };
      };
      tooling: { phpunit: { cmd: ReadonlyArray<string> } };
    };
    expect(authoring.services.appserver.build.app).toEqual([
      { run: 'lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing={{ recipe.testing }}' },
    ]);
    expect(authoring.services.chrome.type).toBe("compose");
    expect(authoring.tooling.phpunit.cmd).toEqual([
      "/app/vendor/bin/phpunit",
      "-c",
      '{{ path.resolve("/app", recipe.webroot) }}/core',
    ]);
    expect(await bundledSimpletestBaseUrl("drupal", options)).toBe("http://appserver:80");
    expect(authoring.services.appserver.environment.MINK_DRIVER_ARGS_WEBDRIVER).toContain('"w3c":true');
  });

  test.each([
    { options: { ...defaults, drupal: 11 }, path: "options.drupal" },
    { options: { ...defaults, drupal: "9" }, path: "options.drupal" },
    { options: { ...defaults, php: "5.6" }, path: "options.php" },
    { options: { ...defaults, webserver: "caddy" }, path: "options.webserver" },
    { options: { ...defaults, database: "sqlite" }, path: "options.database" },
    { options: { ...defaults, composer: "false" }, path: "options.composer" },
    { options: { ...defaults, webroot: "unsafe path" }, path: "options.webroot" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(
        decomposer.decompose({ producer: drupalProducer, options, secrets: {} } as RecipeDecomposeInput),
      ),
    );
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure.reason).toBe("option-type");
      expect(failure.failure.path).toBe(path);
      expect(failure.failure.remediation).toBeString();
    }
  });

  test("selects Drupal 12 and postgres:18 without changing the default major or database", () => {
    expect(defaults.drupal).toBe("11");
    expect(defaults.database).toBe("mariadb:11.4");
    const authoring = authoringOf({
      ...defaults,
      drupal: "12",
      php: "8.5",
      database: "postgres:18",
    }) as {
      services: { appserver: { build: { app: ReadonlyArray<{ run: string }> } }; database: { type: string } };
    };
    expect(authoring.services.appserver.build.app).toEqual([
      { run: 'lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing={{ recipe.testing }}' },
    ]);
    expect(authoring.services.database.type).toBe("{{ recipe.database }}");
  });

  test("publishes an explicit empty auxiliary inventory", () => {
    expect(manifest.files).toEqual([]);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(DRUPAL_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(drupalSnapshot);
    expect(drupalSnapshot.identity.contentDigest).toBe(DRUPAL_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, alternatives])(
    "resolves the snapshot and generated app identically for %j",
    (options) => expectResolvedSnapshot(drupalSnapshot, options, decompose(options)),
  );
});
