import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { LandofileService, PathsService } from "@lando/core/services";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { artifactBuildStepsFor } from "@lando/engine/services/build-key";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import {
  type AppPlan,
  type LoadScopedLandofile,
  PortablePath,
  ServiceName,
  serviceAppMount,
} from "@lando/sdk/schema";
import { planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { BUILTIN_RECIPE_DECOMPOSERS } from "../../src/recipes/builtin/decomposers.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";
import { loadBuiltinRecipe, previewBuiltinRecipe } from "../_support/recipe-output.ts";
import { expectSqliteRecipePlan } from "../_support/sqlite-recipe.ts";

interface CanonicalAnswers {
  readonly name: string;
  readonly extras?: Record<string, string>;
}

const CANONICAL_ANSWERS: Readonly<Record<string, CanonicalAnswers>> = {
  "node-postgres": { name: "node-postgres-canon" },
  wordpress: { name: "wp-canon", extras: { php: "8.3", redis: "false", cron: "true" } },
  bedrock: { name: "bedrock-canon", extras: { php: "8.3", redis: "true", cron: "true" } },
  laravel: {
    name: "laravel-canon",
    extras: { php: "8.3", database: "postgres:16", redis: "true", worker: "true", scheduler: "true" },
  },
  symfony: { name: "symfony-canon", extras: { php: "8.3", database: "postgres:16", redis: "true" } },
  lamp: { name: "lamp-canon", extras: { php: "8.3" } },
  lemp: { name: "lemp-canon", extras: { php: "8.3" } },
  "node-api": {
    name: "node-api-canon",
    extras: { node: "lts", framework: "fastify", database: "postgres" },
  },
  astro: { name: "astro-canon", extras: { node: "lts", database: "none" } },
  sveltekit: {
    name: "sveltekit-canon",
    extras: { node: "lts", adapter: "node", database: "none" },
  },
  nextjs: {
    name: "nextjs-canon",
    extras: { node: "lts", database: "postgres", auth: "none" },
  },
  django: { name: "django-canon", extras: { celery: "true" } },
  drupal: {
    name: "drupal-canon",
    extras: { php: "8.3", database: "mariadb:11.4", cron: "true", testing: "true", webroot: "docroot" },
  },
  "drupal-cms": {
    name: "drupal-cms-canon",
    extras: { php: "8.3", database: "postgres:16", cron: "true", testing: "true", webserver: "nginx" },
  },
  "drupal-contrib": {
    name: "drupal-contrib-canon",
    extras: { php: "8.3", database: "mariadb:11.4", project: "example" },
  },
  "wordpress-plugin": {
    name: "wordpress-plugin-canon",
    extras: { php: "8.3", database: "mariadb:11.4", slug: "example" },
  },
  "ghost-theme": { name: "ghost-theme-canon" },
  fastapi: { name: "fastapi-canon" },
  rails: { name: "rails-canon" },
  jekyll: { name: "jekyll-canon" },
  hugo: { name: "hugo-canon" },
  eleventy: { name: "eleventy-canon" },
  empty: { name: "empty-canon" },
  "node-ts": { name: "node-ts-canon" },
  toolbox: { name: "toolbox-canon" },
  backdrop: { name: "backdrop-canon", extras: { php: "8.3", database: "mysql:8.0" } },
  craft: { name: "craft-canon", extras: { php: "8.3", database: "mysql:8.0" } },
  joomla: { name: "joomla-canon", extras: { php: "8.3", database: "mysql:8.0" } },
  mean: { name: "mean-canon", extras: { node: "22", redis: "true" } },
};

const EXPECTED_PRIMARY_SERVICE: Readonly<Record<string, string | undefined>> = {
  "node-postgres": "web",
  wordpress: "appserver",
  bedrock: "appserver",
  laravel: "appserver",
  symfony: "appserver",
  lamp: "appserver",
  lemp: "appserver",
  "node-api": "api",
  astro: "web",
  sveltekit: "web",
  nextjs: "web",
  django: "web",
  drupal: "appserver",
  "drupal-cms": "appserver",
  "drupal-contrib": "appserver",
  "wordpress-plugin": "appserver",
  "ghost-theme": "ghost",
  fastapi: "web",
  rails: "web",
  jekyll: "builder",
  hugo: "builder",
  eleventy: "builder",
  empty: undefined,
  "node-ts": "web",
  toolbox: "toolbox",
  backdrop: "appserver",
  craft: "appserver",
  joomla: "appserver",
  mean: "api",
};

const providerCapabilities = {
  artifactBuild: true,
  artifactPull: true,
  buildSecrets: true,
  buildSsh: true,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native" as const,
  hostReachability: "native" as const,
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native" as const,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none" as const,
  serviceFileCopy: "none" as const,
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "native" as const,
  routeProvider: true,
  tlsCertificates: "lando" as const,
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "native" as const,
  composeKnobs: { supported: ["restart", "extra_hosts", "shm_size"] as const },
  providerExtensions: ["compose"],
};

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-recipe-matrix-")));
  const previousCwd = process.cwd();
  try {
    return await run(dir);
  } finally {
    // Restore cwd FIRST so a chdir failure cannot block temp-dir cleanup.
    try {
      process.chdir(previousCwd);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
};

const discoverFrom = async (cwd: string): Promise<LoadScopedLandofile> => {
  const previousCwd = process.cwd();
  try {
    process.chdir(cwd);
    return await Effect.runPromise(
      Effect.flatMap(LandofileService, (service) => service.discover).pipe(
        Effect.provide(TestLandofileServiceLayer.layer),
      ),
    );
  } finally {
    process.chdir(previousCwd);
  }
};

const planLandofile = (landofile: LoadScopedLandofile) =>
  Effect.runPromise(
    planWithCapabilities(landofile, providerCapabilities).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );

const expectRecipeWorker = (plan: AppPlan, recipe: "laravel" | "django", sqlite: boolean) => {
  const laravel = recipe === "laravel";
  const source = plan.services[ServiceName.make(laravel ? "appserver" : "web")];
  const worker = plan.services[ServiceName.make("worker")];
  if (!source || !worker) throw new Error(`Missing ${recipe} service or worker`);
  expect(worker).toMatchObject({
    provenance: { derivedFrom: source.name },
    artifact: source.artifact,
    type: source.type,
    entrypoint: ["sh", "-c", laravel ? "php artisan queue:work" : "celery -A config worker --loglevel=info"],
    environment: { SHARED_WORKER_SETTING: "expected", LANDO_SERVICE_FROM: source.name },
    extensions: { compose: { restart: "unless-stopped" } },
    endpoints: [],
    routes: [],
  });
  expect(serviceAppMount(source)?.target).toBe(PortablePath.make("/app"));
  expect(serviceAppMount(worker)).toEqual(serviceAppMount(source));
  expect(worker.dependsOn).toEqual(source.dependsOn);
  expect(worker.dependsOn.map(({ service }) => String(service)).sort()).toEqual([
    "cache",
    ...(sqlite ? [] : ["database"]),
    ...(laravel ? [] : ["python-env"]),
  ]);
  const steps = artifactBuildStepsFor(worker);
  expect(steps).toEqual(artifactBuildStepsFor(source));
  if (!laravel) {
    expect(steps).toContainEqual(expect.objectContaining({ command: ["sh", "-c", "echo shared-build"] }));
    for (const key of ["REDIS_URL", "DATABASE_URL"]) {
      expect(source.environment[key]).toBeDefined();
      expect(worker.environment[key]).toEqual(source.environment[key]);
    }
    const venv = source.mounts.find(({ target }) => target === "/app/.venv");
    if (!venv) throw new Error("Missing Django dependency environment");
    expect(worker.mounts).toContainEqual(venv);
    return;
  }

  for (const extension of ["soap", "redis"]) {
    expect(steps).toContainEqual(expect.objectContaining({ command: expect.stringContaining(extension) }));
  }
  expect(worker.dotenv).toBeUndefined();
  if (sqlite) return;
  expect(source.dotenv?.values).toEqual({
    DB_CONNECTION: "pgsql",
    DB_DATABASE: "laravel-canon",
    DB_HOST: "database",
    DB_PORT: "5432",
    DB_USERNAME: "lando",
    REDIS_HOST: "cache",
  });
  for (const planned of [source, worker]) {
    expect(Object.keys(planned.environment).filter((key) => key.startsWith("DB_"))).toEqual(["DB_PASSWORD"]);
  }
  expect(worker.environment.DB_PASSWORD).toEqual(source.environment.DB_PASSWORD);
};

const DETERMINISTIC_RECIPE_ENV_KEYS = ["LANDO_NODE_VERSION", "LOG_LEVEL"] as const;
const FORBIDDEN_CONTAINER_SELECTOR_ENV = [
  "NODE_ENV",
  "RAILS_ENV",
  "DJANGO_SETTINGS_MODULE",
  "FLASK_APP",
  "APP_ENV",
  "SYMFONY_ENV",
] as const;

const withScrubbedRecipeEnv = async <T>(run: () => Promise<T>): Promise<T> => {
  const scrubbed = DETERMINISTIC_RECIPE_ENV_KEYS;
  const previous: Record<string, string | undefined> = {};
  for (const key of scrubbed) {
    previous[key] = process.env[key];
    delete process.env[key];
  }
  try {
    return await run();
  } finally {
    for (const key of scrubbed) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

describe("recipe layer — every bundled recipe parses, renders, discovers, and plans", () => {
  test("CANONICAL_ANSWERS covers every BUNDLED_RECIPES entry", () => {
    const missing = BUNDLED_RECIPES.filter((entry) => CANONICAL_ANSWERS[entry.id] === undefined).map(
      (entry) => entry.id,
    );
    expect(missing).toEqual([]);
    expect(Object.keys(EXPECTED_PRIMARY_SERVICE).sort()).toEqual(
      BUNDLED_RECIPES.map((entry) => entry.id).sort(),
    );
  });

  test.each([
    ["postgres:18", "postgres:16", "postgresql", "5432", "16&charset=utf8"],
    ["postgres:18", "postgres:19", "postgresql", "5432", "19&charset=utf8"],
    ["postgres:18", "mariadb:11.4", "mysql", "3306", "11.4.0-MariaDB&charset=utf8mb4"],
    ["postgres:18", "mariadb:11.8", "mysql", "3306", "11.8.0-MariaDB&charset=utf8mb4"],
    ["mariadb:11.8", "postgres:16", "postgresql", "5432", "16&charset=utf8"],
    ["mysql:8.4", "mysql:8.0", "mysql", "3306", "8.0.0&charset=utf8mb4"],
    ["postgres:16", "mysql:8.4", "mysql", "3306", "8.4.0&charset=utf8mb4"],
    ["mariadb:11.4", "mysql:9.7", "mysql", "3306", "9.7.0&charset=utf8mb4"],
  ] as const)(
    "plans the Symfony URL after changing %s to %s",
    async (initial, database, driver, port, version) => {
      await withTempCwd(async (dir) => {
        const preview = await previewBuiltinRecipe("symfony", "symfony-edit", { database: initial });
        await writeFile(join(dir, ".lando.yml"), preview.text);
        await writeFile(join(dir, ".lando.local.yml"), `recipe:\n  options:\n    database: ${database}\n`);

        const plan = await planLandofile(await discoverFrom(dir));
        expect(plan.services[ServiceName.make("appserver")]?.environment.DATABASE_URL).toBe(
          `${driver}://lando:lando@database:${port}/symfony-edit?serverVersion=${version}`,
        );
      });
    },
  );

  test.each(BUNDLED_RECIPES.map(({ id }) => id))(
    "%s reads .htaccess and guards uploads below its webroot",
    async (recipeId) => {
      const { document } = await loadBuiltinRecipe(recipeId);
      for (const [name, service] of Object.entries(document.services ?? {})) {
        const servedByApache =
          /^php(?::|$)/u.test(service.type ?? "") && (service.via ?? "apache") === "apache";
        if (servedByApache) expect(service.allowOverride, `${recipeId}/${name} allowOverride`).toBe(true);
        const appMount = typeof service.appMount === "object" ? service.appMount.target : "/app";
        const webroot = posix.relative(appMount, posix.resolve(appMount, service.webroot ?? "."));
        // Entries are relative to the webroot, so one that repeats it protects nothing.
        for (const dir of webroot === "" ? [] : (service.uploadDirs ?? [])) {
          expect(`${dir}/`.startsWith(`${webroot}/`), `${recipeId}/${name} uploadDirs ${dir}`).toBe(false);
        }
      }
    },
  );

  for (const { recipe, sqlite } of [
    ...BUNDLED_RECIPES.map((recipe) => ({ recipe, sqlite: false })),
    ...BUNDLED_RECIPES.filter(({ id }) => ["laravel", "django", "rails"].includes(id)).map((recipe) => ({
      recipe,
      sqlite: true,
    })),
  ]) {
    const recipeId = recipe.id;
    const answersEntry = CANONICAL_ANSWERS[recipeId];
    if (answersEntry === undefined) continue;

    test(`bundled recipe ${recipeId}${sqlite ? " SQLite" : ""}: parse + render + discover + plan`, async () => {
      const answers: Record<string, string> = { name: answersEntry.name, ...answersEntry.extras };
      if (sqlite) answers.database = "sqlite";

      const manifest = recipe.manifest;
      expect(manifest.id, `[${recipeId}] manifest.id mismatch`).toBe(recipeId);
      const manifestFiles = manifest.files ?? [];
      expect(manifestFiles.some(({ dest }) => dest === ".lando.yml")).toBe(false);

      expect(BUILTIN_RECIPE_DECOMPOSERS.has(recipeId), `[${recipeId}] missing registered decomposer`).toBe(
        true,
      );
      const effectiveDests = [
        ".lando.yml",
        ...manifestFiles
          .map((file) => file.dest)
          .filter((dest) => dest !== ".lando.yml" && dest !== ".lando.ts"),
      ];

      await withTempCwd(async (dir) => {
        const result = await initApp({
          cwd: dir,
          recipe: recipeId,
          nonInteractive: true,
          answers,
          userDataRoot: join(dir, "lando-data"),
        });
        expect(result.appName, `[${recipeId}] initApp.appName`).toBe(answersEntry.name);

        const preview = await previewBuiltinRecipe(recipeId, answersEntry.name, result.answers);
        expect(await Bun.file(join(result.directory, ".lando.yml")).text()).toBe(preview.text);
        for (const dest of effectiveDests) {
          const path = join(result.directory, dest);
          const handle = Bun.file(path);
          const exists = await handle.exists();
          expect(exists, `[${recipeId}] expected generated file ${dest} at ${path}`).toBe(true);
          if (!exists) continue;
          expect(handle.size, `[${recipeId}] generated file ${dest} is empty at ${path}`).toBeGreaterThan(0);
        }

        if (recipeId === "drupal-contrib")
          await writeFile(
            join(result.directory, ".lando.local.yml"),
            "recipe:\n  options:\n    database: postgres\n",
          );
        if (recipeId === "laravel" || recipeId === "django") {
          const source = recipeId === "laravel" ? "appserver" : "web";
          const build =
            recipeId === "laravel" ? "extensions: [soap]" : "build: {artifact: echo shared-build}";
          await writeFile(
            join(result.directory, ".lando.local.yml"),
            `services:
  ${source}:
    ${build}
    environment:
      SHARED_WORKER_SETTING: expected
`,
          );
        }
        await withScrubbedRecipeEnv(async () => {
          const landofile = await discoverFrom(result.directory);
          expect(landofile.document.name, `[${recipeId}] discovered landofile.name`).toBe(answersEntry.name);
          expect(landofile.document.recipe, `[${recipeId}] discovered landofile.recipe`).toMatchObject({
            id: recipeId,
            version: manifest.version,
            producer: manifest.snapshot?.identity,
          });

          const appPlan = await planLandofile(landofile);
          if (recipeId === "drupal" || recipeId === "drupal-cms" || recipeId === "drupal-contrib") {
            const environment = appPlan.services[ServiceName.make("appserver")]?.environment;
            const url =
              recipeId === "drupal"
                ? "mysql://lando:lando@database:3306/drupal-canon"
                : `pgsql://lando:lando@database:5432/${answersEntry.name}`;
            expect(environment?.SIMPLETEST_DB).toBe(url);
            if (recipeId === "drupal-cms") expect(environment?.LANDO_DRUPAL_CMS_DB_URL).toBe(url);
          }
          const isWordPress = recipeId === "wordpress" || recipeId === "bedrock";
          if (recipeId === "drupal" || recipeId === "drupal-cms" || isWordPress) {
            const appserver = landofile.document.services?.[ServiceName.make("appserver")];
            expect(appserver?.schedule).toEqual([
              isWordPress
                ? {
                    name: "wp-cron",
                    every: "*/5 * * * *",
                    run: ["wp", "cron", "event", "run", "--due-now"],
                    user: "www-data",
                  }
                : {
                    name: "drupal-cron",
                    every: "@hourly",
                    run: "cd /app && exec vendor/bin/drush cron",
                    user: "www-data",
                  },
            ]);
            const sidecar = appPlan.services[ServiceName.make("appserver-schedule-www-data")];
            expect(sidecar?.user).toBe("www-data");
            expect(sidecar?.workingDirectory).toBe(PortablePath.make("/app"));
            if (!isWordPress) {
              expect(sidecar?.environment.DRUSH_OPTIONS_URI).toEqual({
                _tag: "RouteText",
                parts: [{ service: recipeId === "drupal" ? "appserver" : "edge", encoding: "raw" }],
              });
            }
          }
          if (isWordPress) {
            const siteUrl = {
              _tag: "RouteText",
              parts: [{ service: "appserver", encoding: "raw" }],
            } as const;
            for (const name of ["appserver", "appserver-schedule-www-data"]) {
              expect(appPlan.services[ServiceName.make(name)]?.environment.WP_HOME).toEqual(siteUrl);
            }
          }
          if (recipeId === "bedrock") {
            const appserver = appPlan.services[ServiceName.make("appserver")];
            expect(appserver?.dotenv?.values).toEqual({
              WP_ENV: "development",
              DB_NAME: "bedrock-canon",
              DB_USER: "lando",
              DB_HOST: "database:3306",
              DATABASE_URL: "",
              DISABLE_WP_CRON: "true",
            });
            // Only the password may be a runtime binding; the rest must stay overridable in .env.
            expect(Object.keys(appserver?.environment ?? {}).filter((key) => key.startsWith("DB_"))).toEqual([
              "DB_PASSWORD",
            ]);
          }
          for (const planned of Object.values(appPlan.services)) {
            for (const key of FORBIDDEN_CONTAINER_SELECTOR_ENV) {
              // Ghost runs the packaged CMS, not the mounted theme's test process.
              const expected =
                recipeId === "ghost-theme" && planned.name === "ghost" && key === "NODE_ENV"
                  ? "development"
                  : undefined;
              expect(
                planned.environment[key],
                `[${recipeId}/${planned.name}] unexpected ${key} in container environment`,
              ).toBe(expected);
            }
          }
          if (sqlite) expectSqliteRecipePlan(appPlan, recipeId);
          if (recipeId === "laravel" || recipeId === "django") {
            expectRecipeWorker(appPlan, recipeId, sqlite);
          }
          if (recipeId === "rails") {
            const web = appPlan.services[ServiceName.make("web")];
            expect(web?.environment.RAILS_ENV).toBeUndefined();
            expect(web?.environment.DATABASE_URL).toBeUndefined();
            expect(web?.environment.RAILS_LOG_TO_STDOUT).toBe("true");
            if (sqlite) {
              for (const key of ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD"]) {
                expect(web?.environment[key]).toBeUndefined();
              }
            } else {
              expect(web?.environment).toMatchObject({
                PGHOST: "database",
                PGPORT: "5432",
                PGUSER: "lando",
              });
              expect(web?.environment.PGPASSWORD).toBeDefined();
              expect(appPlan.services[ServiceName.make("database")]?.connection?.creds.database).toBe(
                "app_development",
              );
            }
          }
          if (recipeId === "hugo" || recipeId === "jekyll") {
            const builder = Object.values(appPlan.services).find((service) => service.name === "builder");
            expect(builder?.command).toBe(
              recipeId === "hugo"
                ? "hugo server --bind 0.0.0.0 --port 1313"
                : "bundle exec jekyll serve --host 0.0.0.0 --port 4000",
            );
          }
          expect(appPlan.name, `[${recipeId}] AppPlanner.plan returned wrong app name`).toBe(
            answersEntry.name,
          );
          expect(appPlan.services, `[${recipeId}] AppPlanner.plan returned no services record`).toBeDefined();
          const expectedPrimary = EXPECTED_PRIMARY_SERVICE[recipeId];
          expect(
            appPlan.primaryService === undefined ? [] : [String(appPlan.primaryService)],
            `[${recipeId}] default exec target`,
          ).toEqual(expectedPrimary === undefined ? [] : [expectedPrimary]);
        });
      });
    });
  }
});
