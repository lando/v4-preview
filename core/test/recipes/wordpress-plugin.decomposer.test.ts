import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import {
  wordpressPluginMountTarget,
  wordpressPluginSyncArgv,
} from "../../src/recipes/builtin/wordpress-plugin/stack.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: wordpressPluginDecomposer,
  defaults: wordpressPluginDefaults,
  producer: wordpressPluginProducer,
  snapshot: wordpressPluginSnapshot,
  contentDigest: WORDPRESS_PLUGIN_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("wordpress-plugin");

const defaults = { ...wordpressPluginDefaults };
const alternatives = {
  slug: "hello-theme",
  type: "theme",
  wordpress: "6.6.2",
  php: "8.3",
  webserver: "nginx",
  database: "mysql:8.0",
  composer: "2.7.7",
};
const validInput: RecipeDecomposeInput = {
  producer: wordpressPluginProducer,
  options: defaults,
  secrets: {},
};
const decomposer = wordpressPluginDecomposer({ redactor: createStandaloneRedactor("secrets") });

const decompose = (options: Readonly<Record<string, unknown>>) =>
  Effect.runSync(
    decomposer.decompose({ producer: wordpressPluginProducer, options, secrets: {} } as RecipeDecomposeInput),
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

const pluginDir = "/app";
const pluginAppMount = wordpressPluginMountTarget("{{ recipe.type }}", "{{ recipe.slug }}");
const pluginDatabaseEnv = {
  LANDO_SITE_URL: "{{ services.appserver.url }}",
  WORDPRESS_DB_NAME: "{{ services.database.creds.database }}",
  WORDPRESS_DB_USER: "{{ services.database.creds.user }}",
  WORDPRESS_DB_PASSWORD: "{{ services.database.creds.password }}",
  WORDPRESS_DB_HOST: "database:{{ services.database.port }}",
  WORDPRESS_DB_IDENTITY: "{{ recipe.database }}",
};

describe("wordpress-plugin decomposition", () => {
  test("satisfies the provider-free decomposer contract for valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "wordpress-plugin",
        factory: wordpressPluginDecomposer,
        producer: wordpressPluginProducer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...defaults, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...wordpressPluginProducer, recipeId: "missing" } },
      }),
    );
  });

  test("returns the exact Apache authoring fragment when default options are supplied", () => {
    expect(decompose(defaults).provenance).toEqual({
      id: "wordpress-plugin",
      version: "0.1.0",
      producer: wordpressPluginProducer,
      options: defaults,
    });
    const { tooling, ...config } = authoringOf(defaults) as {
      tooling: Record<string, Record<string, unknown>>;
    };
    expect(config).toEqual({
      runtime: 4,
      primary: "appserver",
      events: { "post-start": [{ task: "wordpress-plugin-sync" }] },
      services: {
        appserver: {
          type: "php:{{ recipe.php }}",
          framework: "wordpress",
          webroot: pluginDir,
          composer: "{{ recipe.composer }}",
          working_dir: pluginDir,
          depends_on: ["database"],
          appMount: { target: pluginAppMount },
          mounts: ["site:/app"],
          environment: pluginDatabaseEnv,
          allowOverride: true,
          uploadDirs: ["wp-content/uploads"],
          port: 80,
          routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
        },
        database: { type: "{{ recipe.database }}" },
      },
    });
    const machine = Object.fromEntries(
      Object.entries(tooling).map(([name, { description: _description, ...task }]) => [name, task]),
    );
    expect(machine).toEqual({
      wp: { service: "appserver", cmds: ["wp"], wrapper: true, dir: pluginDir },
      composer: { service: "appserver", cmds: ["composer"], wrapper: true },
      "wordpress-plugin-sync": {
        service: "appserver",
        arguments: false,
        cmd: [...wordpressPluginSyncArgv],
        dir: pluginDir,
      },
      phpunit: {
        service: "appserver",
        cmd: [":php-local", "phpunit"],
        wrapper: true,
      },
    });
  });

  test("adds the nginx edge service and published URL when nondefault options are supplied", () => {
    const authoring = authoringOf(alternatives) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(authoring.services).sort()).toEqual(["appserver", "database", "edge"]);
    expect(authoring.services.appserver).toMatchObject({
      type: "php:{{ recipe.php }}",
      via: "fpm",
      appMount: { target: pluginAppMount },
      environment: {
        ...pluginDatabaseEnv,
        LANDO_SITE_URL: "{{ services.edge.url }}",
      },
    });
    expect(authoring.services.edge).toEqual({
      type: "nginx",
      backend: "appserver",
      webroot: pluginDir,
      uploadDirs: ["wp-content/uploads"],
      routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
      appMount: { target: pluginAppMount },
      mounts: ["site:/app:ro"],
    });
  });

  test.each([
    { options: { ...defaults, slug: "Example" }, path: "options.slug" },
    { options: { ...defaults, slug: "my plugin" }, path: "options.slug" },
    { options: { ...defaults, type: "mu-plugin" }, path: "options.type" },
    { options: { ...defaults, wordpress: 6.7 }, path: "options.wordpress" },
    { options: { ...defaults, wordpress: "latest; rm -rf /" }, path: "options.wordpress" },
    { options: { ...defaults, php: "5.6" }, path: "options.php" },
    { options: { ...defaults, webserver: "caddy" }, path: "options.webserver" },
    { options: { ...defaults, database: "postgres:16" }, path: "options.database" },
    { options: { ...defaults, composer: "false" }, path: "options.composer" },
  ])("rejects a typed option failure when input is %j", ({ options, path }) => {
    const failure = Effect.runSync(
      Effect.result(
        decomposer.decompose({
          producer: wordpressPluginProducer,
          options,
          secrets: {},
        } as RecipeDecomposeInput),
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
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot with a matching content identity", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(WORDPRESS_PLUGIN_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(wordpressPluginSnapshot);
    expect(wordpressPluginSnapshot.identity.contentDigest).toBe(WORDPRESS_PLUGIN_CONTENT_DIGEST);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
  });

  test.each([defaults, alternatives])(
    "renders the same authoring data from the snapshot when options are %j",
    (options) => {
      expect(Result.getOrThrow(renderRecipeSnapshot(wordpressPluginSnapshot, options))).toEqual(
        liveAuthoringOf(options),
      );
    },
  );
});
