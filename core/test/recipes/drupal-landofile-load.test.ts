import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANDO4_TRANSLATOR_ID, configTranslators } from "@lando/lando4";
import { loadLandofileLayers } from "@lando/landofile/service";
import { createStandaloneRedactor } from "@lando/redaction/service";
import type { ConfigTranslateError, RecipeDecomposeError } from "@lando/sdk/errors";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { PortablePath, ServiceName } from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { simpletestBaseUrl } from "../_support/drupal-testing.ts";

const {
  decomposer: drupalDecomposer,
  defaults: drupalDefaults,
  producer: drupalProducer,
} = bundledRecipe("drupal");
const {
  decomposer: drupalCmsDecomposer,
  defaults: drupalCmsDefaults,
  producer: drupalCmsProducer,
} = bundledRecipe("drupal-cms");
const {
  decomposer: drupalContribDecomposer,
  defaults: drupalContribDefaults,
  producer: drupalContribProducer,
} = bundledRecipe("drupal-contrib");

const loadTranslator = (): Effect.Effect<ConfigTranslatorShape> => {
  const loader = configTranslators.get(LANDO4_TRANSLATOR_ID);
  if (loader === undefined) throw new Error("The lando4 plugin must publish its translator loader.");
  return Effect.promise(async () => loader());
};

const encodedDrupalLandofile = Effect.fnUntraced(function* (
  options: Readonly<Record<string, unknown>>,
  cms = false,
): Effect.fn.Return<string, ConfigTranslateError | RecipeDecomposeError> {
  const decomposer = cms
    ? drupalCmsDecomposer({ redactor: createStandaloneRedactor("secrets") })
    : drupalDecomposer({ redactor: createStandaloneRedactor("secrets") });
  const decomposed = yield* decomposer.decompose({
    producer: cms ? drupalCmsProducer : drupalProducer,
    options,
    secrets: {},
  } as RecipeDecomposeInput);
  const context = { name: "drupalload", ...(decomposed.fragment as Record<string, unknown>) };
  const encode = (yield* loadTranslator()).encode;
  if (encode === undefined) throw new Error("The lando4 translator must publish an encoder.");
  const encoded = yield* encode({ context, fragment: context });
  return encoded.text;
}, Effect.orDie);

const withEncodedApp = async <A>(
  options: Readonly<Record<string, unknown>>,
  run: (appRoot: string) => Promise<A>,
  cms = false,
): Promise<A> => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-drupal-load-"));
  try {
    await writeFile(
      join(appRoot, ".lando.yml"),
      await Effect.runPromise(encodedDrupalLandofile(options, cms)),
    );
    return await run(appRoot);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

describe("the decomposed drupal Landofile on the native load path", () => {
  test("loads with the scaffold command resolved and every shell parameter preserved", async () => {
    await withEncodedApp({ ...drupalDefaults }, async (appRoot) => {
      // When
      const landofile = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));

      // Then
      const tooling = landofile.document.tooling as Record<string, Record<string, unknown>>;
      const services = landofile.document.services as Record<string, Record<string, unknown>>;
      const routes = services.appserver?.routes as ReadonlyArray<Record<string, unknown>>;
      const drupalVersion = drupalDefaults.drupal;
      if (typeof drupalVersion !== "string") throw new TypeError("Expected a Drupal version default");
      const appserverBuild = services.appserver?.build as {
        app?: ReadonlyArray<{ run?: string; user?: string }>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: `lando-drupal-scaffold ${drupalVersion} "$LANDO_WEBROOT" --testing=false` },
      ]);
      expect(appserverBuild?.app).toHaveLength(1);
      expect(appserverBuild?.app?.[0]).not.toHaveProperty("user");
      expect(tooling["drupal-scaffold"]).toBeUndefined();
      expect(tooling.drush?.wrapper).toBe(true);
      expect(tooling.composer?.wrapper).toBe(true);
      expect(tooling.phpcs?.wrapper).toBe(true);
      expect(tooling.phpcs?.cmd).toEqual([":drupal-local", "phpcs"]);
      expect(services.appserver?.type).toBe(`php:${drupalDefaults.php}`);
      expect(services.appserver?.webroot).toBe(drupalDefaults.webroot);
      expect(services.database?.type).toBe(drupalDefaults.database);
      expect(routes[0]?.hostname).toBe("{{ app.name }}.{{ router.defaultDomain }}");
    });
  });

  test("resolves recipe.drupal in the scaffold command", async () => {
    await withEncodedApp(drupalDefaults, async (appRoot) => {
      await writeFile(join(appRoot, ".lando.local.yml"), 'recipe:\n  options:\n    drupal: "10"\n');
      const landofile = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));
      const services = landofile.document.services as Record<string, Record<string, unknown>>;
      const appserverBuild = services.appserver?.build as {
        app?: ReadonlyArray<{ run?: string }>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: 'lando-drupal-scaffold 10 "$LANDO_WEBROOT" --testing=false' },
      ]);
    });
    await withEncodedApp({ ...drupalDefaults, drupal: "12", php: "8.5" }, async (appRoot) => {
      const landofile = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));
      const services = landofile.document.services as Record<string, Record<string, unknown>>;
      const appserverBuild = services.appserver?.build as {
        app?: ReadonlyArray<{ run?: string }>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: 'lando-drupal-scaffold 12 "$LANDO_WEBROOT" --testing=false' },
      ]);
    });
  });

  test("updates the scaffold, service and tooling when local recipe options change", async () => {
    await withEncodedApp({ ...drupalDefaults, drupal: "12", php: "8.5" }, async (appRoot) => {
      await writeFile(
        join(appRoot, ".lando.local.yml"),
        "recipe:\n  options:\n    drupal: '11'\n    testing: true\n",
      );
      // When
      const landofile = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));

      // Then
      const tooling = landofile.document.tooling as Record<string, Record<string, unknown>>;
      const services = landofile.document.services as Record<string, Record<string, unknown>>;
      const appserverBuild = services.appserver?.build as {
        app?: ReadonlyArray<{ run?: string; user?: string }>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: 'lando-drupal-scaffold 11 "$LANDO_WEBROOT" --testing=true' },
      ]);
      expect(tooling["drupal-scaffold"]).toBeUndefined();
      expect(tooling.phpunit?.service).toBe("appserver");
      expect(services.chrome?.type).toBe("compose");
      expect(services.appserver?.type).toBe("php:8.5");
    });
  });
});

describe("the decomposed Drupal CMS Landofile on the native load path", () => {
  test("connects PHPUnit and Chrome through the relocated nginx site", async () => {
    await withEncodedApp(
      {
        ...drupalCmsDefaults,
        webroot: "docroot",
        webserver: "nginx",
        database: "postgres:16",
        testing: false,
      },
      async (appRoot) => {
        await writeFile(join(appRoot, ".lando.local.yml"), "recipe:\n  options:\n    testing: true\n");
        const loaded = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));
        const { document } = loaded;
        expect(await simpletestBaseUrl(loaded)).toBe("http://edge:80");
        const appserverBuild = document.services?.[ServiceName.make("appserver")]?.build as {
          app?: ReadonlyArray<{ run?: string; user?: string }>;
          artifact?: ReadonlyArray<unknown>;
        };
        expect(appserverBuild?.app).toEqual([
          { run: 'lando-drupal-cms-scaffold "$LANDO_WEBROOT" --testing=true' },
        ]);
        expect(appserverBuild?.artifact).toEqual([
          { run: "apt-get update && apt-get install -y --no-install-recommends git", user: "root" },
        ]);
        expect(document.tooling?.["drupal-cms-scaffold"]).toBeUndefined();
        expect(document.tooling?.phpunit?.cmd).toEqual([
          "/app/vendor/bin/phpunit",
          "-c",
          "/app/docroot/core",
        ]);
        expect(document.services?.[ServiceName.make("edge")]?.webroot).toBe(PortablePath.make("docroot"));
        expect(document.services?.[ServiceName.make("chrome")]?.image).toStartWith(
          "selenium/standalone-chromium:",
        );
        expect(document.services?.[ServiceName.make("appserver")]?.environment).toMatchObject({
          BROWSERTEST_OUTPUT_DIRECTORY: "/app/docroot/sites/simpletest/browser_output",
        });
      },
      true,
    );
  });
  test("connects PHPUnit directly to Apache without an edge", async () => {
    await withEncodedApp(
      { ...drupalCmsDefaults, webserver: "apache", testing: true },
      async (appRoot) => {
        const loaded = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));
        expect(await simpletestBaseUrl(loaded)).toBe("http://appserver:80");
      },
      true,
    );
  });
  test("loads the scaffold command and database configuration", async () => {
    await withEncodedApp(
      { ...drupalCmsDefaults },
      async (appRoot) => {
        const landofile = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));
        const tooling = landofile.document.tooling as Record<string, Record<string, unknown>>;
        const services = landofile.document.services as Record<string, Record<string, unknown>>;
        const appserverBuild = services.appserver?.build as {
          app?: ReadonlyArray<{ run?: string; user?: string }>;
          artifact?: ReadonlyArray<unknown>;
        };
        expect(appserverBuild?.app).toEqual([
          { run: 'lando-drupal-cms-scaffold "$LANDO_WEBROOT" --testing=false' },
        ]);
        expect(appserverBuild?.app).toHaveLength(1);
        expect(appserverBuild?.app?.[0]).not.toHaveProperty("user");
        expect(appserverBuild?.artifact).toEqual([
          { run: "apt-get update && apt-get install -y --no-install-recommends git", user: "root" },
        ]);
        expect(tooling["drupal-cms-scaffold"]).toBeUndefined();
        expect(services.chrome).toBeUndefined();
        expect(tooling.phpunit).toBeUndefined();
        expect(tooling.drush?.wrapper).toBe(true);
        expect(tooling.composer?.wrapper).toBe(true);
        expect(tooling.phpstan?.wrapper).toBe(true);
        expect(tooling.phpstan?.cmd).toEqual([":drupal-local", "phpstan"]);
        expect(services.appserver?.type).toBe(`php:${drupalCmsDefaults.php}`);
        expect(services.appserver?.webroot).toBe(drupalCmsDefaults.webroot);
        expect(services.database?.type).toBe(drupalCmsDefaults.database);
        expect(services.appserver?.mounts).toBeUndefined();
      },
      true,
    );
  });
});

describe("the decomposed Drupal contrib Landofile on the native load path", () => {
  test("loads the nested mount, site volume, chrome service, and site sync", async () => {
    const options = {
      ...drupalContribDefaults,
      type: "theme",
      project: "hello_theme",
      drupal: "11.4",
    };
    const decomposer = drupalContribDecomposer({ redactor: createStandaloneRedactor("secrets") });
    const decomposed = Effect.runSync(
      decomposer.decompose({
        producer: drupalContribProducer,
        options,
        secrets: {},
      }),
    );
    const context = { name: "drupalcontribload", ...(decomposed.fragment as Record<string, unknown>) };
    const encode = (await Effect.runPromise(loadTranslator())).encode;
    if (encode === undefined) throw new Error("The lando4 translator must publish an encoder.");
    const encoded = await Effect.runPromise(encode({ context, fragment: context }));
    const appRoot = await mkdtemp(join(tmpdir(), "lando-drupal-contrib-load-"));
    try {
      await writeFile(join(appRoot, ".lando.yml"), encoded.text);
      const landofile = await Effect.runPromise(loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")));
      const tooling = landofile.document.tooling as Record<string, Record<string, unknown>>;
      const services = landofile.document.services as Record<string, Record<string, unknown>>;
      expect(tooling["drupal-contrib-sync"]?.cmd).toEqual([
        "lando-drupal-contrib-sync",
        "theme",
        "hello_theme",
        "11.4",
      ]);
      expect(landofile.document.events).toEqual({ "post-start": [{ task: "drupal-contrib-sync" }] });
      expect(tooling.composer?.dir).toBe("/app");
      expect(tooling.phpunit?.user).toBe("www-data");
      expect(services.appserver?.webroot).toBe("/app/web");
      expect(services.appserver?.appMount).toEqual({
        target: "/app/web/themes/custom/hello_theme",
      });
      expect(services.chrome?.type).toBe("compose");
      expect(services.chrome?.image).toBe("selenium/standalone-chromium:155.0-20261010");
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });
});
