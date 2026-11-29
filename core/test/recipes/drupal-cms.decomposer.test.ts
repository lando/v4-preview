import { describe, expect, test } from "bun:test";
import { runConfigTranslator } from "@lando/landofile/config-translate";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import { ConfigTranslateInput, type RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { drupalCmsInstallCommand } from "../../src/recipes/builtin/drupal-cms/commands.ts";
import {
  DRUPAL_CMS_PHP_INI,
  DRUPAL_CMS_PHP_INI_PATH,
  DRUPAL_CMS_PHP_INI_TARGET,
} from "../../src/recipes/builtin/drupal-cms/php-config.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: drupalCmsDecomposer,
  defaults: drupalCmsDefaults,
  producer: drupalCmsProducer,
  snapshot: drupalCmsSnapshot,
  contentDigest: DRUPAL_CMS_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("drupal-cms");

import { makeRecipeConfigTranslator } from "../../src/recipes/config-translator.ts";

const defaults = { ...drupalCmsDefaults };
const alternatives = {
  php: "8.2",
  webserver: "nginx",
  database: "postgres:16",
  composer: "2.7.7",
  webroot: "/app/docroot",
};
const validInput: RecipeDecomposeInput = { producer: drupalCmsProducer, options: defaults, secrets: {} };
const decomposer = drupalCmsDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, unknown>>) =>
  Effect.runSync(
    decomposer.decompose({ producer: drupalCmsProducer, options, secrets: {} } as RecipeDecomposeInput),
  );

const authoringOf = (options: Readonly<Record<string, unknown>>) => {
  const { recipe: _recipe, ...authoring } = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Unknown),
  )(decompose(options).fragment);
  return authoring;
};

describe("drupal-cms decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "drupal-cms",
        factory: drupalCmsDecomposer,
        producer: drupalCmsProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...drupalCmsProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact Apache authoring fragment when default options are supplied", () => {
    expect(decompose(defaults).provenance).toEqual({
      id: "drupal-cms",
      version: "0.1.0",
      producer: drupalCmsProducer,
      options: defaults,
    });
    expect(authoringOf(defaults)).toEqual({
      runtime: 4,
      services: {
        appserver: {
          type: "php:{{ recipe.php }}",
          primary: true,
          framework: "drupal",
          environment: {
            LANDO_DRUPAL_CMS_DB_URL:
              "mysql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}",
          },
          webroot: "{{ recipe.webroot }}",
          composer: "{{ recipe.composer }}",
          allowOverride: true,
          uploadDirs: ["sites/*/files"],
          port: 80,
          depends_on: ["database"],
          mounts: [
            { source: `./${DRUPAL_CMS_PHP_INI_PATH}`, target: DRUPAL_CMS_PHP_INI_TARGET, readOnly: true },
          ],
          build: {
            artifact: [
              { run: "apt-get update && apt-get install -y --no-install-recommends git", user: "root" },
            ],
            app: [{ run: 'lando-drupal-cms-scaffold "$LANDO_WEBROOT" --testing=false' }],
          },
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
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
        "drupal-cms-install": {
          service: "appserver",
          dir: "/app",
          description: "Install Drupal CMS 2 using the drupal_cms_starter recipe.",
          arguments: false,
          cmd: drupalCmsInstallCommand,
        },
      },
    });
  });

  test("selects the PostgreSQL install command and the nginx edge for nondefault options", () => {
    const authoring = authoringOf(alternatives) as {
      services: Record<string, unknown>;
      tooling: { "drupal-cms-install": { cmd: string } };
    };
    expect(Object.keys(authoring.services).sort()).toEqual(["appserver", "database", "edge"]);
    expect(authoring.services.appserver).toMatchObject({
      primary: true,
      via: "fpm",
      build: {
        artifact: [{ run: "apt-get update && apt-get install -y --no-install-recommends git", user: "root" }],
      },
    });
    expect(authoring.services.edge).not.toHaveProperty("primary");
    expect(authoring.services.edge).toHaveProperty("routes");
    expect(authoring.services.edge).toMatchObject({ uploadDirs: ["sites/*/files"] });
    expect(authoring.services.appserver).toMatchObject({
      environment: {
        LANDO_DRUPAL_CMS_DB_URL:
          "pgsql://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}",
      },
    });
  });

  test("includes an editable PHP memory limit asset and mount for Apache and FPM", () => {
    expect(DRUPAL_CMS_PHP_INI).toBe("memory_limit = 512M\n");
    expect(DRUPAL_CMS_PHP_INI_TARGET < "/usr/local/etc/php/conf.d/zz-custom.ini").toBe(true);
    expect(manifest.files).toContainEqual({
      src: "assets/drupal-cms.ini",
      dest: DRUPAL_CMS_PHP_INI_PATH,
      template: false,
    });

    for (const options of [defaults, alternatives]) {
      const authoring = authoringOf(options) as {
        services: {
          appserver: {
            primary?: boolean;
            routes?: ReadonlyArray<unknown>;
            mounts: ReadonlyArray<{ source: string; target: string; readOnly: boolean }>;
          };
          edge?: { primary?: boolean; routes?: ReadonlyArray<unknown> };
        };
      };
      expect(authoring.services.appserver.mounts).toContainEqual({
        source: `./${DRUPAL_CMS_PHP_INI_PATH}`,
        target: DRUPAL_CMS_PHP_INI_TARGET,
        readOnly: true,
      });
      expect(authoring.services.appserver.primary).toBe(true);
      if (options.webserver === "nginx") {
        expect(authoring.services.appserver.routes).toBeUndefined();
        expect(authoring.services.edge?.primary).toBeUndefined();
        expect(authoring.services.edge?.routes).toEqual([
          { hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" },
        ]);
      } else {
        expect(authoring.services.appserver.routes).toHaveLength(1);
        expect(authoring.services.edge).toBeUndefined();
      }
    }
  });

  test("prepares and verifies Drupal public files protection during install", () => {
    const authoring = authoringOf(defaults) as {
      tooling: { "drupal-cms-install": { cmd: string } };
    };
    const command = authoring.tooling["drupal-cms-install"].cmd;

    expect(command).toBe(drupalCmsInstallCommand);
    expect(command).toContain('mkdir -p -- "$lando_public" && vendor/bin/drush site:install');
    expect(command).toContain(
      'php:eval \'if (!\\Drupal::service("file.htaccess_writer")->write("public://", FALSE))',
    );
    expect(command).toContain('if test "$LANDO_HOST_OS" = win32; then');
    expect(command).toContain('test ! -L "$lando_path"');
    expect(command).toContain('test "$(realpath -m -- "$lando_public")" = "$lando_public"');
    expect(command).toContain('if test "$lando_mount_uid" -ne 0 && test "$lando_mount_gid" -ne 0; then');
    expect(command).toContain('test "$lando_worker_uid:$lando_worker_gid" = "$lando_mount_owner"');

    expect(command).toContain('chown -hR -P -- "$lando_worker_user:$lando_worker_group" "$lando_public"');
  });
  test("parses generated install tooling through the recipe translator", async () => {
    const translator = makeRecipeConfigTranslator({
      decomposers: new Map([["drupal-cms", drupalCmsDecomposer]]),
      redactor: createStandaloneRedactor("secrets"),
    });
    const request = Schema.decodeUnknownSync(ConfigTranslateInput)({
      _tag: "recipe-request",
      recipe: { id: "drupal-cms", version: drupalCmsProducer.manifestVersion },
      sourceId: "recipe:drupal-cms:init",
      answers: { ...defaults, name: "drupal-cms-app" },
      secretAnswers: {},
    });

    const translated = await Effect.runPromise(runConfigTranslator(translator, request));
    expect(translated.outputs).toHaveLength(1);
    const authoring = translated.outputs[0]?.fragment as {
      tooling: { "drupal-cms-install": { cmd: string } };
    };
    expect(authoring.tooling["drupal-cms-install"].cmd).toBe(drupalCmsInstallCommand);
  });

  test.skipIf(process.platform === "win32")(
    "keeps install tooling valid when the dispatcher appends forwarded arguments",
    () => {
      // The tooling dispatcher adds this suffix when the command has no positional references.
      const compiled = [drupalCmsInstallCommand, '"$@"'].join(" ");
      const result = Bun.spawnSync(["sh", "-n", "-c", compiled, "lando-tooling"]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    },
  );

  test("keeps the container helper scaffold command through snapshot encoding", () => {
    const rendered = Result.getOrThrow(renderRecipeSnapshot(drupalCmsSnapshot, defaults)) as {
      services: {
        appserver: {
          build: {
            artifact: ReadonlyArray<unknown>;
            app: ReadonlyArray<{ run: string; user?: string }>;
          };
        };
      };
      tooling: Record<string, unknown>;
    };
    expect(rendered.services.appserver.build.app).toEqual([
      { run: 'lando-drupal-cms-scaffold "$LANDO_WEBROOT" --testing=false' },
    ]);
    expect(rendered.services.appserver.build.app).toHaveLength(1);
    expect(rendered.services.appserver.build.app[0]).not.toHaveProperty("user");
    expect(rendered.services.appserver.build.artifact).toEqual([
      { run: "apt-get update && apt-get install -y --no-install-recommends git", user: "root" },
    ]);
    expect(rendered.tooling["drupal-cms-scaffold"]).toBeUndefined();
  });

  test.each([
    { options: { ...defaults, php: 83 }, path: "options.php" },
    { options: { ...defaults, webserver: "caddy" }, path: "options.webserver" },
    { options: { ...defaults, database: "sqlite" }, path: "options.database" },
    { options: { ...defaults, composer: "false" }, path: "options.composer" },
    { options: { ...defaults, webroot: "unsafe path" }, path: "options.webroot" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(
        decomposer.decompose({ producer: drupalCmsProducer, options, secrets: {} } as RecipeDecomposeInput),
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
    expect(manifest.files).toEqual([
      { src: "assets/drupal-cms.ini", dest: DRUPAL_CMS_PHP_INI_PATH, template: false },
    ]);
    expect(manifest.postInit).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual(drupalCmsSnapshot.assets);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(DRUPAL_CMS_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(drupalCmsSnapshot);
    expect(drupalCmsSnapshot.identity.contentDigest).toBe(DRUPAL_CMS_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, alternatives])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(drupalCmsSnapshot, options))).toEqual(
        authoringOf(options),
      );
    },
  );
});
