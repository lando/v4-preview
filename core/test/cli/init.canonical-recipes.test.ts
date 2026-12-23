import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/core/schema";
import { LandofileService } from "@lando/core/services";
import { Effect } from "effect";

import {
  BUILTIN_RECIPE_DECOMPOSERS,
  builtinRecipeDecomposerIds,
} from "../../src/recipes/builtin/decomposers.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";
import { bundledManifest } from "../_support/recipe-output.ts";

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-init-canonical-")));
  const previousCwd = process.cwd();
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  process.env.LANDO_USER_DATA_ROOT = join(dir, "lando-data");
  try {
    return await run(dir);
  } finally {
    process.chdir(previousCwd);
    if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    await rm(dir, { recursive: true, force: true });
  }
};

const discoverFrom = async (cwd: string) => {
  const previousCwd = process.cwd();
  try {
    process.chdir(cwd);
    return await Effect.runPromise(
      Effect.flatMap(LandofileService, (landofileService) => landofileService.discover).pipe(
        Effect.map((compiled) => compiled.document),
        Effect.provide(TestLandofileServiceLayer.layer),
      ),
    );
  } finally {
    process.chdir(previousCwd);
  }
};

interface CanonicalCase {
  readonly recipe: string;
  readonly answers: Record<string, string>;
  readonly expectedServices: ReadonlyArray<{ readonly name: string; readonly type: string }>;
  readonly expectedTooling?: ReadonlyArray<string>;
}

const CANONICAL_CASES: ReadonlyArray<CanonicalCase> = [
  {
    recipe: "wordpress",
    answers: { name: "wp-app", php: "8.3", redis: "false" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb" },
    ],
    expectedTooling: ["wp", "wp-config", "wp-install", "wp-replace-url", "composer", "create-project"],
  },
  {
    recipe: "bedrock",
    answers: { name: "bedrock-app", php: "8.3", redis: "true" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb" },
      { name: "cache", type: "redis" },
    ],
    expectedTooling: ["wp", "wp-install", "wp-replace-url", "composer", "create-project"],
  },
  {
    recipe: "laravel",
    answers: {
      name: "laravel-app",
      php: "8.3",
      database: "postgres:16",
      worker: "true",
      scheduler: "true",
    },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "postgres:16" },
      { name: "cache", type: "redis" },
      { name: "node", type: "node:22" },
      { name: "worker", type: "php:8.3" },
    ],
    expectedTooling: ["artisan", "composer", "create-project"],
  },
  {
    recipe: "symfony",
    answers: { name: "symfony-app", php: "8.3", database: "postgres:16" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "postgres:16" },
      { name: "cache", type: "redis" },
    ],
    expectedTooling: ["console", "composer", "create-project"],
  },
  {
    recipe: "lamp",
    answers: { name: "lamp-app", php: "8.3" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["composer", "create-project", "php"],
  },
  {
    recipe: "lemp",
    answers: { name: "lemp-app", php: "8.3" },
    expectedServices: [
      { name: "web", type: "nginx" },
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb" },
    ],
    expectedTooling: ["composer", "create-project", "php"],
  },
  {
    recipe: "drupal",
    answers: { name: "drupal-app", php: "8.3", database: "mariadb:11.4" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["drush", "dr", "composer", "phpcs", "phpcbf", "phpstan"],
  },
  {
    recipe: "drupal-cms",
    answers: { name: "drupal-cms-app", php: "8.3", database: "mariadb:11.4" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["drush", "dr", "composer", "phpcs", "phpcbf", "phpstan", "drupal-cms-install"],
  },
  {
    recipe: "drupal-contrib",
    answers: {
      name: "drupal-contrib-app",
      drupal: "12",
      php: "8.5",
      database: "postgres:18",
      project: "example",
    },
    expectedServices: [
      { name: "appserver", type: "php:8.5" },
      { name: "database", type: "postgres:18" },
      { name: "chrome", type: "compose" },
    ],
    expectedTooling: [
      "drush",
      "dr",
      "composer",
      "drupal-contrib-sync",
      "phpunit",
      "phpcs",
      "phpcbf",
      "phpstan",
    ],
  },
  {
    recipe: "wordpress-plugin",
    answers: { name: "wordpress-plugin-app", php: "8.3", database: "mariadb:11.4", slug: "example" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["wp", "composer", "wordpress-plugin-sync", "phpunit"],
  },
  {
    recipe: "node-api",
    answers: { name: "node-api-app", node: "lts", framework: "fastify", database: "postgres" },
    expectedServices: [
      { name: "api", type: "node:lts" },
      { name: "database", type: "postgres" },
    ],
    expectedTooling: ["node"],
  },
  {
    recipe: "backdrop",
    answers: { name: "backdrop-app", php: "8.3", database: "mariadb:11.4" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["bee", "composer", "create-project", "php"],
  },
  {
    recipe: "craft",
    answers: { name: "craft-app", php: "8.3", database: "mariadb:11.4" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["craft", "craft-install", "composer", "create-project", "php"],
  },
  {
    recipe: "joomla",
    answers: { name: "joomla-app", php: "8.3", database: "mariadb:11.4" },
    expectedServices: [
      { name: "appserver", type: "php:8.3" },
      { name: "database", type: "mariadb:11.4" },
    ],
    expectedTooling: ["joomla", "composer", "create-project", "php"],
  },
  {
    recipe: "mean",
    answers: { name: "mean-app", node: "lts", redis: "false" },
    expectedServices: [
      { name: "api", type: "node:lts" },
      { name: "database", type: "mongodb" },
    ],
    expectedTooling: ["node"],
  },
  {
    recipe: "astro",
    answers: { name: "astro-app", node: "lts", database: "none" },
    expectedServices: [{ name: "web", type: "node:lts" }],
    expectedTooling: ["astro", "dev"],
  },
  {
    recipe: "sveltekit",
    answers: { name: "svelte-app", node: "lts", adapter: "node", database: "none" },
    expectedServices: [{ name: "web", type: "node:lts" }],
    expectedTooling: ["svelte", "dev"],
  },
  {
    recipe: "nextjs",
    answers: { name: "nextjs-app", node: "lts", database: "postgres", auth: "none" },
    expectedServices: [
      { name: "web", type: "node:lts" },
      { name: "database", type: "postgres" },
    ],
    expectedTooling: ["next", "nextjs-scaffold"],
  },
  {
    recipe: "django",
    answers: { name: "django-app", celery: "true" },
    expectedServices: [
      { name: "web", type: "python:3.12" },
      { name: "database", type: "postgres" },
      { name: "cache", type: "redis" },
      { name: "worker", type: "python:3.12" },
    ],
    expectedTooling: ["django", "pip"],
  },
  {
    recipe: "fastapi",
    answers: { name: "fastapi-app" },
    expectedServices: [
      { name: "web", type: "python:3.12" },
      { name: "database", type: "postgres" },
      { name: "cache", type: "redis" },
    ],
    expectedTooling: ["uvicorn", "pip"],
  },
  {
    recipe: "rails",
    answers: { name: "rails-app" },
    expectedServices: [
      { name: "web", type: "ruby:3.3" },
      { name: "database", type: "postgres" },
      { name: "cache", type: "redis" },
    ],
    expectedTooling: ["rails", "bundle", "rake"],
  },
  {
    recipe: "jekyll",
    answers: { name: "jekyll-app" },
    expectedServices: [
      { name: "builder", type: "ruby:3.3" },
      { name: "web", type: "static:nginx" },
    ],
    expectedTooling: ["jekyll", "bundle"],
  },
  {
    recipe: "hugo",
    answers: { name: "hugo-app" },
    expectedServices: [
      { name: "builder", type: "node:lts" },
      { name: "web", type: "static:nginx" },
    ],
    expectedTooling: ["hugo"],
  },
  {
    recipe: "eleventy",
    answers: { name: "eleventy-app" },
    expectedServices: [
      { name: "builder", type: "node:lts" },
      { name: "web", type: "static:nginx" },
    ],
    expectedTooling: ["eleventy"],
  },
  {
    recipe: "empty",
    answers: { name: "empty-app" },
    expectedServices: [],
  },
];

describe("BUILTIN_RECIPE_DECOMPOSERS — bundled set", () => {
  test("contains every shipped bundled recipe id", () => {
    const ids = builtinRecipeDecomposerIds();
    const required = [
      "node-postgres",
      "wordpress",
      "bedrock",
      "laravel",
      "symfony",
      "lamp",
      "lemp",
      "node-api",
      "astro",
      "sveltekit",
      "nextjs",
      "django",
      "drupal",
      "drupal-cms",
      "drupal-contrib",
      "wordpress-plugin",
      "fastapi",
      "rails",
      "jekyll",
      "hugo",
      "eleventy",
      "empty",
      "node-ts",
      "toolbox",
      "backdrop",
      "craft",
      "joomla",
      "mean",
    ];
    expect([...ids].sort()).toEqual([...required].sort());
    for (const id of required) {
      expect(BUILTIN_RECIPE_DECOMPOSERS.has(id)).toBe(true);
    }
  });
});

describe("lando init — canonical common-stack recipes", () => {
  for (const canonical of [
    ...CANONICAL_CASES,
    ...CANONICAL_CASES.filter(({ recipe }) => ["laravel", "django", "rails"].includes(recipe)).map(
      (entry) => ({
        ...entry,
        answers: { ...entry.answers, name: `${entry.recipe}-sqlite`, database: "sqlite" },
        expectedServices: entry.expectedServices.filter(({ name }) => name !== "database"),
      }),
    ),
  ]) {
    test(`renders the ${canonical.recipe} recipe with ${canonical.answers.name} answers`, async () => {
      await withTempCwd(async (dir) => {
        const result = await initApp({
          cwd: dir,
          recipe: canonical.recipe,
          nonInteractive: true,
          answers: canonical.answers,
        });
        expect(result.appName).toBe(canonical.answers.name as string);
        expect(await Bun.file(join(result.directory, ".lando.yml")).exists()).toBe(true);

        const landofile = await discoverFrom(result.directory);
        expect(landofile.name).toBe(canonical.answers.name);
        const manifest = bundledManifest(canonical.recipe);
        expect(landofile.recipe).toMatchObject({
          id: canonical.recipe,
          version: manifest.version,
          producer: manifest.snapshot?.identity,
        });
        if (typeof landofile.recipe !== "object") throw new Error("Expected generated recipe provenance");
        expect(landofile.recipe.options).toEqual(
          Object.fromEntries(Object.entries(result.answers).filter(([name]) => name !== "name")),
        );

        const services = landofile.services ?? {};
        const actualServiceNames = Object.keys(services).sort();
        const expectedServiceNames = canonical.expectedServices.map((s) => s.name).sort();
        expect(actualServiceNames).toEqual(expectedServiceNames);
        for (const expected of canonical.expectedServices) {
          const service = services[ServiceName.make(expected.name)];
          expect(service).toBeDefined();
          expect(service?.type).toBe(expected.type);
        }

        if (canonical.expectedTooling !== undefined) {
          const tooling = landofile.tooling ?? {};
          const actualToolingIds = Object.keys(tooling).sort();
          const expectedToolingIds = [...canonical.expectedTooling].sort();
          expect(actualToolingIds).toEqual(expectedToolingIds);
          if (["drupal", "drupal-cms", "drupal-contrib"].includes(canonical.recipe)) {
            for (const tool of ["drush", "dr", "phpcs", "phpcbf", "phpstan"]) {
              expect(tooling[tool]).toMatchObject({
                service: "appserver",
                cmd: [":drupal-local", tool],
                wrapper: true,
              });
            }
          }
        }
      });
    });
  }
});

describe("lando init — transaction and user-owned scaffolds", () => {
  test("node-postgres scaffold has no ownership markers or managed-file ledger", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "node-postgres",
        nonInteractive: true,
        yes: true,
        answers: { name: "marker-app" },
        userDataRoot: join(dir, "lando-data"),
      });

      const landofile = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(landofile).not.toContain("lando-generated");

      const packageJson = JSON.parse(await Bun.file(join(result.directory, "package.json")).text());
      expect(packageJson["x-lando-generated"]).toBeUndefined();
      expect(packageJson.name).toBe("marker-app");

      const serverJs = await Bun.file(join(result.directory, "server.js")).text();
      expect(serverJs).not.toContain("lando-generated");

      const entries = await readdir(join(dir, "lando-data"), { recursive: true });
      expect(entries.filter((entry) => entry.endsWith("ledger.json"))).toEqual([]);
    });
  });
});
