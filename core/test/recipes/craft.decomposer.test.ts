import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import {
  CRAFT_PHP_INI,
  CRAFT_PHP_INI_PATH,
  CRAFT_PHP_INI_TARGET,
} from "../../src/recipes/builtin/craft/php-config.ts";
import { createProjectTool } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: craftDecomposer,
  defaults: craftDefaults,
  producer: craftProducer,
  snapshot: craftSnapshot,
  contentDigest: CRAFT_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("craft");

const defaults = { ...craftDefaults };
const alternatives = { php: "8.2", database: "mysql:8.0", composer: "2.7.7", webroot: "/app/public" };
const validInput: RecipeDecomposeInput = { producer: craftProducer, options: defaults, secrets: {} };
const decomposer = craftDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, unknown>>) =>
  Effect.runSync(
    decomposer.decompose({ producer: craftProducer, options, secrets: {} } as RecipeDecomposeInput),
  );

const authoringOf = (options: Readonly<Record<string, unknown>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};

const craftDotenvValues = {
  CRAFT_DB_DRIVER: "mysql",
  CRAFT_DB_SERVER: "database",
  CRAFT_DB_PORT: "{{ services.database.port }}",
  CRAFT_DB_DATABASE: "{{ services.database.creds.database }}",
  CRAFT_DB_USER: "{{ services.database.creds.user }}",
  CRAFT_DEV_MODE: true,
  CRAFT_ENVIRONMENT: "dev",
  CRAFT_ALLOW_ADMIN_CHANGES: true,
  CRAFT_DISALLOW_ROBOTS: true,
} as const;

describe("craft decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "craft",
        factory: craftDecomposer,
        producer: craftProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...craftProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact authoring fragment when default options are supplied", () => {
    const result = decompose(defaults);
    expect(result.provenance).toEqual({
      id: "craft",
      version: "0.1.0",
      producer: craftProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      primary: "appserver",
      services: {
        appserver: {
          type: "php:{{ recipe.php }}",
          framework: "craft",
          uploadDirs: ["cpresources"],
          webroot: "{{ recipe.webroot }}",
          composer: "{{ recipe.composer }}",
          allowOverride: true,
          port: 80,
          depends_on: ["database"],
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
          environment: {
            CRAFT_DB_PASSWORD: "{{ services.database.creds.password }}",
            PRIMARY_SITE_URL: "{{ service.url }}",
          },
          dotenv: { seed: ".env.example.dev", values: craftDotenvValues },
          mounts: [{ source: `./${CRAFT_PHP_INI_PATH}`, target: CRAFT_PHP_INI_TARGET, readOnly: true }],
        },
        database: { type: "{{ recipe.database }}" },
      },
      tooling: {
        php: {
          service: "appserver",
          description: "Run the PHP CLI inside the appserver service.",
          cmds: ["php"],
          wrapper: true,
        },
        composer: {
          service: "appserver",
          description: "Run Composer inside the appserver service.",
          cmds: ["composer"],
          wrapper: true,
        },
        "create-project": createProjectTool,
        craft: {
          service: "appserver",
          description: "Run the Craft CLI inside the appserver service.",
          cmd: [":php-local", "craft"],
          wrapper: true,
        },
        "craft-install": {
          service: "appserver",
          description: "Install Craft at the URL Lando publishes.",
          cmd: [
            ":php-local",
            "craft",
            "install",
            "--site-url={{ services.appserver.url }}",
            "--interactive=0",
          ],
          wrapper: true,
        },
      },
    });
  });

  test("rejects PHP 8.1 because Craft 5 requires PHP 8.2 or newer", () => {
    const failure = Effect.runSync(
      Effect.result(
        decomposer.decompose({
          producer: craftProducer,
          options: { ...defaults, php: "8.1" },
          secrets: {},
        } as RecipeDecomposeInput),
      ),
    );
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure.reason).toBe("option-type");
      expect(failure.failure.path).toBe("options.php");
      expect(failure.failure.remediation).toBeString();
    }
  });

  test("defaults the webroot to web and keeps uploadDirs webroot-relative", () => {
    expect(defaults.webroot).toBe("web");
    const authoring = authoringOf(defaults) as {
      services: { appserver: { webroot: string; uploadDirs: readonly string[] } };
    };
    expect(authoring.services.appserver.webroot).toBe("{{ recipe.webroot }}");
    expect(authoring.services.appserver.uploadDirs).toEqual(["cpresources"]);
  });

  test("writes Craft dotenv keys, including development defaults, and leaves install secrets empty", () => {
    const authoring = authoringOf(defaults) as {
      services: {
        appserver: {
          dotenv: { seed: string; values: Record<string, unknown> };
          environment: Record<string, unknown>;
        };
      };
    };
    expect(authoring.services.appserver.dotenv.seed).toBe(".env.example.dev");
    expect(authoring.services.appserver.dotenv.values).toEqual(craftDotenvValues);
    expect(authoring.services.appserver.dotenv.values).not.toHaveProperty("CRAFT_APP_ID");
    expect(authoring.services.appserver.dotenv.values).not.toHaveProperty("CRAFT_SECURITY_KEY");
    expect(authoring.services.appserver.environment).toEqual({
      CRAFT_DB_PASSWORD: "{{ services.database.creds.password }}",
      PRIMARY_SITE_URL: "{{ service.url }}",
    });
  });

  test("publishes craft and craft-install tooling through :php-local", () => {
    const authoring = authoringOf(defaults) as {
      tooling: Record<string, { service?: string; description?: string; cmd?: unknown; wrapper?: boolean }>;
    };
    expect(authoring.tooling.craft).toEqual({
      service: "appserver",
      description: "Run the Craft CLI inside the appserver service.",
      cmd: [":php-local", "craft"],
      wrapper: true,
    });
    expect(authoring.tooling["craft-install"]).toEqual({
      service: "appserver",
      description: "Install Craft at the URL Lando publishes.",
      cmd: [":php-local", "craft", "install", "--site-url={{ services.appserver.url }}", "--interactive=0"],
      wrapper: true,
    });
  });

  test("includes an editable PHP memory limit asset and mount", () => {
    expect(CRAFT_PHP_INI).toBe("memory_limit = 512M\n");
    expect(CRAFT_PHP_INI_TARGET < "/usr/local/etc/php/conf.d/zz-custom.ini").toBe(true);
    expect(manifest.files).toContainEqual({
      src: "assets/craft.ini",
      dest: CRAFT_PHP_INI_PATH,
      template: false,
    });
    const authoring = authoringOf(defaults) as {
      services: {
        appserver: { mounts: ReadonlyArray<{ source: string; target: string; readOnly: boolean }> };
      };
    };
    expect(authoring.services.appserver.mounts).toContainEqual({
      source: `./${CRAFT_PHP_INI_PATH}`,
      target: CRAFT_PHP_INI_TARGET,
      readOnly: true,
    });
  });

  test.each([
    { options: { ...defaults, php: 83 }, path: "options.php" },
    { options: { ...defaults, php: "8.1" }, path: "options.php" },
    { options: { ...defaults, php: "5.6" }, path: "options.php" },
    { options: { ...defaults, database: "sqlite" }, path: "options.database" },
    { options: { ...defaults, composer: false }, path: "options.composer" },
    { options: { ...defaults, webroot: "unsafe path" }, path: "options.webroot" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(
        decomposer.decompose({ producer: craftProducer, options, secrets: {} } as RecipeDecomposeInput),
      ),
    );
    expect(Result.isFailure(failure)).toBe(true);
    if (Result.isFailure(failure)) {
      expect(failure.failure.reason).toBe("option-type");
      expect(failure.failure.path).toBe(path);
      expect(failure.failure.remediation).toBeString();
    }
  });

  test("publishes the PHP ini asset with declared files and postInit", () => {
    expect(manifest.files).toEqual([{ src: "assets/craft.ini", dest: CRAFT_PHP_INI_PATH, template: false }]);
    expect(manifest.postInit).toHaveLength(2);
    expect(manifest.snapshot?.assets).toEqual(craftSnapshot.assets);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(CRAFT_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(craftSnapshot);
    expect(craftSnapshot.identity.contentDigest).toBe(CRAFT_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
    expect(craftSnapshot.defaults).toEqual(defaults);
    expect(craftSnapshot.optionTypes).toEqual({
      php: { kind: "enum", values: ["8.2", "8.3", "8.4", "8.5", "8.6"] },
      database: { kind: "enum", values: ["mariadb:11.4", "mysql:8.0"] },
      composer: { kind: "enum", values: ["2", "2.7.7"] },
      webroot: { kind: "string", pattern: "^[A-Za-z0-9._/-]+$" },
    });
  });

  test.each([defaults, alternatives])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(craftSnapshot, options))).toEqual(authoringOf(options));
    },
  );
});
