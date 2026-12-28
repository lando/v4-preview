import { describe, expect, test } from "bun:test";
import * as Registry from "@lando/engine/plugins/registry";
import { PortablePath, ServiceName } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { DEFAULT_PHP_VERSION as SERVICE_DEFAULT_PHP_VERSION } from "@lando/service-lando/services/default-images";
import { Effect } from "effect";
import { DEFAULT_PHP_VERSION, SUPPORTED_RECIPE_PHP_VERSIONS } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { loadBuiltinRecipe } from "../_support/recipe-output.ts";

describe("compiled PHP source behavior", () => {
  test("publishes all PHP versions with the intended default and stays synced with the php service catalog", async () => {
    expect(DEFAULT_PHP_VERSION).toBe("8.5");
    expect(DEFAULT_PHP_VERSION).toBe(SERVICE_DEFAULT_PHP_VERSION);
    const service = await Effect.runPromise(
      PluginRegistry.pipe(
        Effect.flatMap((registry) => registry.loadServiceType(`php:${DEFAULT_PHP_VERSION}`)),
        Effect.provide(Registry.layer),
      ),
    );
    const catalogVersions = Object.keys(service.artifacts ?? {});
    expect(catalogVersions).toEqual([...SUPPORTED_RECIPE_PHP_VERSIONS]);

    const { snapshot } = bundledRecipe("lamp");
    expect(snapshot.optionTypes.php).toEqual({
      kind: "enum",
      values: [...SUPPORTED_RECIPE_PHP_VERSIONS],
    });
    expect(snapshot.defaults).toEqual({
      php: DEFAULT_PHP_VERSION,
      database: "mariadb:11.4",
      composer: "2",
      webroot: ".",
    });

    for (const recipe of [
      "lamp",
      "lemp",
      "drupal",
      "drupal-cms",
      "drupal-contrib",
      "laravel",
      "symfony",
      "wordpress",
      "wordpress-plugin",
      "backdrop",
      "joomla",
      "bedrock",
      "craft",
    ]) {
      const recipeSnapshot = bundledRecipe(recipe).snapshot;
      expect(recipeSnapshot.defaults.php, recipe).toBe(DEFAULT_PHP_VERSION);
      const option = recipeSnapshot.optionTypes.php;
      expect(option?.kind, recipe).toBe("enum");
      if (option?.kind === "enum") {
        const expectedSuffix = catalogVersions.slice(catalogVersions.length - option.values.length);
        expect([...option.values], recipe).toEqual(expectedSuffix);
      }
    }
  });
  test.each(["/app", "/app/web", "/app/public", ".", "web", "./public/"])(
    "retains supported webroot %s",
    async (webroot) => {
      const loaded = await loadBuiltinRecipe("lamp", { webroot });
      expect(loaded.document.services?.[ServiceName.make("appserver")]?.webroot).toBe(
        PortablePath.make(webroot),
      );
    },
  );
  test.each(["", "public files", "web;echo"])(
    "rejects unsupported webroot %s before encoding",
    async (webroot) => {
      await expect(loadBuiltinRecipe("lamp", { webroot })).rejects.toMatchObject({
        _tag: "RecipeInitBlockedError",
        stage: "translate",
      });
    },
  );
  test("resolves Apache defaults with versioned PHP and database, routes and override support", async () => {
    const loaded = await loadBuiltinRecipe("drupal");
    expect(loaded.document.primary).toBe(ServiceName.make("appserver"));
    const app = loaded.document.services?.[ServiceName.make("appserver")];
    expect(app).toMatchObject({
      type: `php:${DEFAULT_PHP_VERSION}`,
      allowOverride: true,
      port: 80,
      composer: "2",
    });
    expect(app?.via).toBeUndefined();
    expect(app?.routes).toEqual([{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }]);
    expect(loaded.document.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
  });
  test("places nginx routes on an edge and leaves FPM without Apache fields", async () => {
    const loaded = await loadBuiltinRecipe("drupal", {
      webserver: "nginx",
      webroot: ".",
      database: "postgres:16",
    });
    const app = loaded.document.services?.[ServiceName.make("appserver")];
    expect(loaded.document.primary).toBe(ServiceName.make("appserver"));
    expect(app).toMatchObject({ via: "fpm" });
    expect(app?.routes).toBeUndefined();
    expect(app?.port).toBeUndefined();
    expect(app?.allowOverride).toBeUndefined();
    expect(loaded.document.services?.[ServiceName.make("edge")]).toMatchObject({
      backend: "appserver",
      webroot: ".",
      routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
    });
    expect(loaded.document.services?.[ServiceName.make("database")]?.type).toBe("postgres:16");
  });
  test("retains typed false composer after the generated Landofile reloads", async () => {
    const loaded = await loadBuiltinRecipe("lamp", { composer: false });
    expect(loaded.document.services?.[ServiceName.make("appserver")]?.composer).toBe(false);
  });
  test("keeps each framework's database default", () => {
    expect(bundledRecipe("laravel").snapshot.defaults.database).toBe("mariadb:11.4");
    expect(bundledRecipe("symfony").snapshot.defaults.database).toBe("postgres:18");
  });
});

describe("PHP database choices", () => {
  test("offers catalog images only for each recipe's supported database families", async () => {
    const choices = (family: string) =>
      PluginRegistry.pipe(
        Effect.flatMap((registry) => registry.loadServiceType(family)),
        Effect.map((service) =>
          Object.keys(service.artifacts ?? {}).map((version) => `${family}:${version}`),
        ),
      );
    const { maria, mysql, postgres } = await Effect.runPromise(
      Effect.all({
        maria: choices("mariadb"),
        mysql: choices("mysql"),
        postgres: choices("postgres"),
      }).pipe(Effect.provide(Registry.layer)),
    );
    const check = (recipe: string, values: string[]) => {
      const option = bundledRecipe(recipe).snapshot.optionTypes.database;
      expect(option?.kind, recipe).toBe("enum");
      if (option?.kind === "enum") expect([...option.values].sort(), recipe).toEqual(values.sort());
    };
    for (const recipe of ["lamp", "joomla", "backdrop", "craft", "wordpress-plugin"]) {
      check(recipe, [...maria, ...mysql]);
    }
    check("laravel", [...maria, ...postgres, "sqlite", ...mysql]);
    check("symfony", [...maria, ...postgres, ...mysql]);
    // Drupal 11, which these recipes install by default, needs PostgreSQL 16 or newer.
    for (const recipe of ["drupal", "drupal-cms", "drupal-contrib"]) {
      check(recipe, [...maria, ...mysql, "postgres:16", "postgres:17", "postgres:18", "postgres:19"]);
    }
  });

  test.each([
    ["postgres:19", "pgsql"],
    ["mariadb:11.8", "mysql"],
    ["mysql:8.4", "mysql"],
  ])("connects Laravel and its worker to %s", async (database, connection) => {
    const { document } = await loadBuiltinRecipe("laravel", { database, worker: true, scheduler: true });
    expect(document.services?.[ServiceName.make("database")]?.type).toBe(database);
    expect(document.services?.[ServiceName.make("appserver")]).toMatchObject({
      dotenv: { values: { DB_CONNECTION: connection, DB_HOST: "database" } },
      environment: { DB_PASSWORD: "{{ services.database.creds.password }}" },
    });
    expect(document.services?.[ServiceName.make("worker")]?.from).toBe(ServiceName.make("appserver"));
  });

  test.each(["postgres:20", "mariadb:10.6", "mysql:5.7"])(
    "rejects unsupported Laravel database %s",
    async (database) => {
      await expect(loadBuiltinRecipe("laravel", { database })).rejects.toMatchObject({
        _tag: "RecipeInitBlockedError",
        stage: "translate",
      });
    },
  );
});
