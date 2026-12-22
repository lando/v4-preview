import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ServiceName } from "@lando/core/schema";
import { LandofileService } from "@lando/core/services";
import { PromptValidationError, RecipePromptValidationError } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";

import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";
import { previewBuiltinRecipe } from "../_support/recipe-output.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-option-parity-")));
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

const runCli = async (
  args: ReadonlyArray<string>,
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    env: { ...process.env, LANDO_USER_DATA_ROOT: join(cwd, "lando-data") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

describe("recipe option parity", () => {
  test("lamp --yes fills php, composer, webroot, and versioned mariadb defaults", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "lamp",
        nonInteractive: true,
        yes: true,
        answers: { name: "lamp-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).not.toContain("via:");
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain('webroot: "."');
      expect(yaml).toContain('type: "{{ recipe.database }}"');

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe(".");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
    });
  });

  test("lamp CLI --yes writes the same default Landofile", async () => {
    await withTempCwd(async (dir) => {
      const spawned = await runCli(
        [
          "init",
          "option-parity-lamp",
          "--recipe=lamp",
          "--yes",
          "--no-interactive",
          "--name=option-parity-lamp",
        ],
        dir,
      );
      expect(spawned.exitCode).toBe(0);
      const yaml = await Bun.file(join(dir, "option-parity-lamp", ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).not.toContain("via:");
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain('webroot: "."');
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      const expected = await previewBuiltinRecipe("lamp", "option-parity-lamp", {
        name: "option-parity-lamp",
      });
      expect(yaml).toBe(expected.text);
      const landofile = await discoverFrom(join(dir, "option-parity-lamp"));
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe(".");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
    });
  });

  test("drupal non-default answers emit nginx FPM, postgres 18, composer pin, and Drupal 12 scaffold", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "drupal",
        nonInteractive: true,
        answers: {
          name: "drupal-edge",
          php: "8.5",
          webserver: "nginx",
          database: "postgres:18",
          composer: "2",
          drupal: "12",
          webroot: "web",
        },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).toContain("via: fpm");
      expect(yaml).toContain("type: nginx");
      expect(yaml).toContain("backend: appserver");
      expect(yaml).not.toContain("allowOverride:");
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain("lando-drupal-scaffold");
      expect(yaml).not.toContain("drupal-scaffold:");

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.5");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      const appserverBuild = landofile.services?.[ServiceName.make("appserver")]?.build as {
        app?: ReadonlyArray<{ run?: string; user?: string }>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: 'lando-drupal-scaffold 12 "$LANDO_WEBROOT" --testing=false' },
      ]);
      expect(appserverBuild?.app).toHaveLength(1);
      expect(appserverBuild?.app?.[0]).not.toHaveProperty("user");
      expect(landofile.tooling?.["drupal-scaffold"]).toBeUndefined();
      expect(landofile.services?.[ServiceName.make("appserver")]?.via).toBe("fpm");
      expect(landofile.services?.[ServiceName.make("edge")]?.type).toBe("nginx");
      expect(landofile.services?.[ServiceName.make("edge")]?.uploadDirs).toEqual(["sites/*/files"]);
      expect(String(landofile.services?.[ServiceName.make("edge")]?.webroot ?? "")).toBe("web");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("postgres:18");
    });
  });

  test("wordpress lemp and laravel still render their expected services", async () => {
    await withTempCwd(async (dir) => {
      const wordpress = await initApp({
        cwd: dir,
        recipe: "wordpress",
        nonInteractive: true,
        answers: { name: "wp-adjacent", php: "8.3", redis: "false" },
      });
      const wordpressFile = await discoverFrom(wordpress.directory);
      expect(wordpressFile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.3");
      expect(wordpressFile.services?.[ServiceName.make("database")]?.type).toBe("mariadb");
    });
    await withTempCwd(async (dir) => {
      const lemp = await initApp({
        cwd: dir,
        recipe: "lemp",
        nonInteractive: true,
        answers: { name: "lemp-adjacent", php: "8.3" },
      });
      const lempFile = await discoverFrom(lemp.directory);
      expect(lempFile.services?.[ServiceName.make("web")]?.type).toBe("nginx");
      expect(lempFile.services?.[ServiceName.make("web")]?.uploadDirs).toBeUndefined();
      expect(lempFile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.3");
      expect(lempFile.services?.[ServiceName.make("database")]?.type).toBe("mariadb");
    });
    await withTempCwd(async (dir) => {
      const laravel = await initApp({
        cwd: dir,
        recipe: "laravel",
        nonInteractive: true,
        answers: { name: "laravel-adjacent", php: "8.3", database: "postgres:16", worker: "true" },
      });
      const laravelFile = await discoverFrom(laravel.directory);
      expect(laravelFile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.3");
      expect(laravelFile.services?.[ServiceName.make("database")]?.type).toBe("postgres:16");
      expect(laravelFile.services?.[ServiceName.make("worker")]?.via).toBe("cli");
      expect(laravelFile.services?.[ServiceName.make("worker")]?.type).toBe("php:8.3");
    });
  });

  test("default drupal still serves /app/web with project-local Drush", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "drupal",
        nonInteractive: true,
        yes: true,
        answers: { name: "drupal-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('php: "8.4"');
      expect(yaml).toContain("webroot: web");
      expect(Bun.YAML.parse(yaml)).toMatchObject({ tooling: { drush: { cmd: [":drupal-local", "drush"] } } });
      expect(yaml).toContain("allowOverride: true");
      expect(yaml).not.toContain("via:");
    });
  });

  test("drupal rejects composer false because scaffold needs Composer", async () => {
    await withTempCwd(async (dir) => {
      const promise = initApp({
        cwd: dir,
        recipe: "drupal",
        nonInteractive: true,
        answers: { name: "needs-composer", composer: "false" },
      });
      await expect(promise).rejects.toBeInstanceOf(RecipePromptValidationError);
    });
  });

  test("webroot with unsupported characters fails closed with RecipePromptValidationError", async () => {
    await withTempCwd(async (dir) => {
      const promise = initApp({
        cwd: dir,
        recipe: "lamp",
        nonInteractive: true,
        answers: { name: "bad-webroot", webroot: "unsafe path" },
      });
      await expect(promise).rejects.toBeInstanceOf(RecipePromptValidationError);
    });
  });

  test("drupal-cms default still uses /app/web, project-local Drush, and the cms scaffold", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "drupal-cms",
        nonInteractive: true,
        yes: true,
        answers: { name: "cms-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('php: "8.4"');
      expect(yaml).toContain("webroot: web");
      expect(Bun.YAML.parse(yaml)).toMatchObject({ tooling: { drush: { cmd: [":drupal-local", "drush"] } } });
      expect(yaml).toContain("lando-drupal-cms-scaffold");
      expect(yaml).not.toContain("drupal-cms-scaffold:");
      expect(yaml).not.toContain("recommended-project");
      const landofile = await discoverFrom(result.directory);
      const appserverBuild = landofile.services?.[ServiceName.make("appserver")]?.build as {
        app?: ReadonlyArray<{ run?: string; user?: string }>;
        artifact?: ReadonlyArray<unknown>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: 'lando-drupal-cms-scaffold "$LANDO_WEBROOT" --testing=false' },
      ]);
      expect(appserverBuild?.app).toHaveLength(1);
      expect(appserverBuild?.app?.[0]).not.toHaveProperty("user");
      expect(appserverBuild?.artifact).toHaveLength(1);
      expect(landofile.tooling?.["drupal-cms-scaffold"]).toBeUndefined();
    });
  });

  test("drupal-contrib init writes a nested app mount, /app site volume, and helper tooling", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "drupal-contrib",
        nonInteractive: true,
        yes: true,
        answers: { name: "contrib-defaults", project: "example" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      // Allows room for Chrome, test environment, and contrib tooling, but not an embedded scaffold script.
      expect(Buffer.byteLength(yaml)).toBeLessThan(6_000);
      const landofile = await discoverFrom(result.directory);
      const appserver = landofile.services?.[ServiceName.make("appserver")];
      expect(appserver?.webroot).toBe(PortablePath.make("/app/web"));
      expect(appserver?.mounts).toEqual(["site:/app"]);
      expect(appserver?.appMount).toEqual({
        target: "/app/web/modules/custom/example",
      });
      expect(Object.keys(appserver?.environment ?? {})).toContain("SIMPLETEST_DB");
      expect(landofile.services?.[ServiceName.make("chrome")]?.image).toBe(
        "selenium/standalone-chromium:155.0-20261010",
      );
      expect(landofile.events).toEqual({ "post-start": [{ task: "drupal-contrib-sync" }] });
      expect(landofile.tooling?.["drupal-contrib-sync"]).toMatchObject({
        arguments: false,
        cmd: ["lando-drupal-contrib-sync", "module", "example", "11"],
      });
      expect(landofile.tooling?.phpunit).toMatchObject({
        wrapper: true,
        cmd: ["/app/vendor/bin/phpunit", "-c", "/app/web/core"],
      });
    });
  });

  test.each([
    { drupal: "12", php: "8.4", database: "postgres:18", notices: ["recipe.options.php", "issues/3596"] },
    {
      drupal: "12.1",
      php: "8.5",
      database: "postgres:16",
      notices: ["recipe.options.database", "issues/3596"],
    },
    { drupal: "12", php: "8.6", database: "mariadb:11.4", notices: ["issues/3596"] },
    { drupal: "11.4", php: "8.4", database: "postgres:16", notices: [] },
    { drupal: "11", php: "8.2", database: "mariadb:11.4", notices: ["recipe.options.php"] },
  ])("drupal-contrib init selects notices for $drupal on PHP $php and $database", async (entry) => {
    await withTempCwd(async (dir) => {
      const { notices, ...answers } = entry;
      const result = await initApp({
        cwd: dir,
        recipe: "drupal-contrib",
        nonInteractive: true,
        yes: true,
        answers: { name: "contrib-notices", ...answers },
      });
      expect(
        result.messages.flatMap((message) => message.match(/recipe\.options\.\w+|issues\/3596/g) ?? []),
      ).toEqual([...notices]);
    });
  });

  test("wordpress-plugin init writes a nested app mount, /app site volume, and helper tooling", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "wordpress-plugin",
        nonInteractive: true,
        yes: true,
        answers: { name: "plugin-defaults", slug: "example" },
      });
      const landofile = await discoverFrom(result.directory);
      const appserver = landofile.services?.[ServiceName.make("appserver")];
      expect(appserver?.webroot).toBe(PortablePath.make("/app"));
      expect(appserver?.framework).toBe("wordpress");
      expect(appserver?.mounts).toEqual(["site:/app"]);
      expect(appserver?.appMount).toEqual({
        target: "/app/wp-content/plugins/example",
      });
      expect(landofile.events).toEqual({ "post-start": [{ task: "wordpress-plugin-sync" }] });
      expect(landofile.tooling?.["wordpress-plugin-sync"]).toMatchObject({
        arguments: false,
        cmd: [
          "/run/lando/helper/engines/lando-container-helper",
          "wordpress-plugin-sync",
          "plugin",
          "example",
          "latest",
        ],
      });
      expect(landofile.tooling?.phpunit).toMatchObject({
        wrapper: true,
        cmd: [":php-local", "phpunit"],
      });
    });
  });

  test("composer false emits a boolean and drops composer tooling", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "lamp",
        nonInteractive: true,
        answers: { name: "no-composer", composer: "false" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toMatch(/composer:\s+false\b/);
      expect(yaml).not.toMatch(/^ {2}composer:$/m);
      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe(false);
      expect(landofile.tooling?.composer).toBeUndefined();
    });
  });

  test("laravel --yes fills php, composer, public webroot, versioned mariadb, and redis", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "laravel",
        nonInteractive: true,
        yes: true,
        answers: { name: "laravel-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).not.toMatch(/^ {4}via:/m);
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain("webroot: public");
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).toContain("type: redis");
      expect(yaml).toContain("artisan:");
      expect(yaml).toMatch(/^ {2}composer:$/m);
      expect(yaml).not.toMatch(/^ {2}worker:$/m);

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe("public");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
      expect(landofile.services?.[ServiceName.make("cache")]?.type).toBe("redis");
      expect(landofile.services?.[ServiceName.make("worker")]).toBeUndefined();
      expect(landofile.services?.[ServiceName.make("appserver")]?.schedule).toBeUndefined();
      expect(landofile.tooling?.artisan).toBeDefined();
      expect(landofile.tooling?.composer).toBeDefined();
    });
  });

  test("symfony --yes fills php, composer, public webroot, versioned postgres, and redis", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "symfony",
        nonInteractive: true,
        yes: true,
        answers: { name: "symfony-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).not.toMatch(/^ {4}via:/m);
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain("webroot: public");
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).toContain("type: redis");
      expect(yaml).toContain("console:");
      expect(yaml).toMatch(/^ {2}composer:$/m);

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe("public");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("postgres:16");
      expect(landofile.services?.[ServiceName.make("cache")]?.type).toBe("redis");
      expect(landofile.tooling?.console).toBeDefined();
      expect(landofile.tooling?.composer).toBeDefined();
    });
  });

  test("laravel worker uses via cli and honors non-default stack answers", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "laravel",
        nonInteractive: true,
        answers: {
          name: "laravel-worker",
          php: "8.1",
          database: "postgres:16",
          composer: "2.7.7",
          webroot: "./public/",
          worker: "true",
        },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).toContain('composer: "{{ recipe.composer }}"');
      expect(yaml).toContain("webroot: ./public/");
      expect(yaml).toContain("via: cli");
      expect(yaml).toContain("php artisan queue:work");

      const landofile = await discoverFrom(result.directory);
      const worker = landofile.services?.[ServiceName.make("worker")];
      expect(worker?.type).toBe("php:8.1");
      expect(worker?.via).toBe("cli");
      expect(worker?.allowOverride).toBeUndefined();
      expect(worker?.port).toBeUndefined();
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.1");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("postgres:16");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2.7.7");
    });
  });

  test("laravel scheduler adds a timed job as the web user", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "laravel",
        nonInteractive: true,
        answers: { name: "laravel-scheduler", scheduler: "true" },
      });
      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.schedule).toEqual([
        {
          name: "laravel-scheduler",
          every: "* * * * *",
          run: ["php", "/app/artisan", "schedule:run"],
          user: "www-data",
        },
      ]);
      expect(landofile.services?.[ServiceName.make("worker")]).toBeUndefined();
    });
  });

  test("laravel rejects composer false and unsafe webroot characters", async () => {
    await withTempCwd(async (dir) => {
      const noComposer = initApp({
        cwd: dir,
        recipe: "laravel",
        nonInteractive: true,
        answers: { name: "needs-composer", composer: "false" },
      });
      await expect(noComposer).rejects.toBeInstanceOf(RecipePromptValidationError);
    });
    await withTempCwd(async (dir) => {
      const relativeWebroot = initApp({
        cwd: dir,
        recipe: "laravel",
        nonInteractive: true,
        answers: { name: "bad-webroot", webroot: "unsafe path" },
      });
      await expect(relativeWebroot).rejects.toBeInstanceOf(RecipePromptValidationError);
    });
  });

  test("backdrop --yes fills php, composer, webroot, versioned mariadb, bee, and BACKDROP_SETTINGS", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "backdrop",
        nonInteractive: true,
        yes: true,
        answers: { name: "backdrop-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain('webroot: "."');
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).not.toContain("framework:");
      expect(yaml).toContain("allowOverride: true");
      expect(yaml).toContain("bee:");
      expect(yaml).toContain("BACKDROP_SETTINGS");
      const landofile = await discoverFrom(result.directory);
      const settings = landofile.services?.[ServiceName.make("appserver")]?.environment?.BACKDROP_SETTINGS;
      // App identity is planner-owned; discovery preserves its binding.
      expect(landofile.name).toBe("backdrop-defaults");
      expect(settings).toContain('"database":"{{ services.database.creds.database }}"');
      expect(settings).toContain('"username":"lando"');
      expect(settings).toContain('"password":"lando"');
      expect(yaml).not.toContain("via:");

      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe(".");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
    });
  });

  test("joomla --yes fills php, composer, webroot, versioned mariadb, and joomla cli", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "joomla",
        nonInteractive: true,
        yes: true,
        answers: { name: "joomla-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain('webroot: "."');
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).not.toContain("framework:");
      expect(yaml).toContain("joomla:");
      expect(Bun.YAML.parse(yaml)).toMatchObject({
        tooling: { joomla: { cmd: [":php-local", "cli/joomla.php"] } },
      });
      expect(yaml).not.toContain("via:");

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe(".");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
    });
  });

  test("bedrock --yes fills php 8.4, webroot web, mariadb, and no cache", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "bedrock",
        nonInteractive: true,
        yes: true,
        answers: { name: "bedrock-defaults" },
      });
      const landofile = await discoverFrom(result.directory);
      const appserver = landofile.services?.[ServiceName.make("appserver")];
      expect(appserver?.type).toBe("php:8.4");
      expect(String(appserver?.webroot ?? "")).toBe("web");
      expect(appserver?.uploadDirs).toEqual(["app/uploads"]);
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb");
      expect(landofile.services?.[ServiceName.make("cache")]).toBeUndefined();
    });
  });

  test("craft --yes fills php 8.4, webroot web, mysql dotenv, and craft cli", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "craft",
        nonInteractive: true,
        yes: true,
        answers: { name: "craft-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "php:{{ recipe.php }}"');
      expect(yaml).toContain('composer: "2"');
      expect(yaml).toContain("webroot: web");
      expect(yaml).toContain('type: "{{ recipe.database }}"');
      expect(yaml).not.toContain("framework:");
      expect(yaml).toContain("CRAFT_DB_DRIVER: mysql");
      expect(yaml).toContain("CRAFT_DB_PASSWORD:");
      expect(yaml).toContain("PRIMARY_SITE_URL:");
      expect(Bun.YAML.parse(yaml)).toMatchObject({
        tooling: {
          craft: { cmd: [":php-local", "craft"] },
          "craft-install": {
            cmd: [
              ":php-local",
              "craft",
              "install",
              "--site-url={{ services.appserver.url }}",
              "--interactive=0",
            ],
          },
        },
      });
      expect(yaml).not.toContain("via:");

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("appserver")]?.type).toBe("php:8.4");
      expect(landofile.services?.[ServiceName.make("appserver")]?.composer).toBe("2");
      expect(String(landofile.services?.[ServiceName.make("appserver")]?.webroot ?? "")).toBe("web");
      expect(landofile.services?.[ServiceName.make("database")]?.type).toBe("mariadb:11.4");
    });
  });

  test("mean --yes fills node lts, mongodb, npm start, and express scaffold files", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "mean",
        nonInteractive: true,
        yes: true,
        answers: { name: "mean-defaults" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain('type: "node:{{ recipe.node }}"');
      expect(yaml).toContain("type: mongodb");
      expect(yaml).not.toContain("command: npm start");
      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("api")]?.type).toBe("node:lts");
      expect(landofile.name).toBe("mean-defaults");
      expect(landofile.services?.[ServiceName.make("api")]?.environment?.MONGO_URL).toBe(
        "mongodb://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}?authSource=admin",
      );
      expect(yaml).not.toContain("type: redis");

      const packageJson = await Bun.file(join(result.directory, "package.json")).text();
      const serverJs = await Bun.file(join(result.directory, "server.js")).text();
      expect(packageJson).toContain("express");
      expect(serverJs).toContain("express");
    });
  });

  test("mean redis true adds a redis cache and REDIS_URL", async () => {
    await withTempCwd(async (dir) => {
      const result = await initApp({
        cwd: dir,
        recipe: "mean",
        nonInteractive: true,
        answers: { name: "mean-redis", node: "22", redis: "true" },
      });
      const yaml = await Bun.file(join(result.directory, ".lando.yml")).text();
      expect(yaml).toContain("type: redis");
      expect(yaml).toContain("REDIS_URL");

      const landofile = await discoverFrom(result.directory);
      expect(landofile.services?.[ServiceName.make("api")]?.type).toBe("node:22");
      expect(landofile.services?.[ServiceName.make("cache")]?.type).toBe("redis");
    });
  });

  test("lamp rejects Composer 2.7.7 on PHP 8.5", async () => {
    await withTempCwd(async (dir) => {
      const promise = initApp({
        cwd: dir,
        recipe: "lamp",
        nonInteractive: true,
        answers: { name: "php85-incompat", php: "8.5", composer: "2.7.7" },
      });
      await expect(promise).rejects.toBeInstanceOf(PromptValidationError);
      const error = await promise.catch((cause: unknown) => cause);
      if (!(error instanceof PromptValidationError)) {
        throw new Error(`expected PromptValidationError, got ${String(error)}`);
      }
      const text = `${error.message}\n${error.issue}`;
      expect(text).toMatch(/cannot run on PHP 8\.5/);
      expect(text).toMatch(/2\.10\.2/);
    });
  });
});
