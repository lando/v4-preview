import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ServiceName } from "@lando/core/schema";
import { LandofileService } from "@lando/core/services";
import { Effect } from "effect";

import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const run = async (
  command: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>> = {},
): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [...command],
    cwd,
    env: { ...process.env, ...env },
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

const withTempDir = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-drupal-recipe-"));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("lando init Drupal recipe", () => {
  test("renders the scaffold workflow through the native dispatcher", async () => {
    await withTempDir(async (dir) => {
      // Given
      const appDir = join(dir, "drupal-app");

      // When
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "init",
          "drupal-app",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-app",
          "--answer=php=8.3",
          "--answer=database=mariadb:11.4",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      // Then
      expect(result.exitCode).toBe(0);
      const landofile = await Bun.file(join(appDir, ".lando.yml")).text();
      expect(landofile).toContain('    cmd: [":drupal-local", drush]\n');
      expect(Bun.YAML.parse(landofile)).toMatchObject({
        tooling: { dr: { service: "appserver", cmd: [":drupal-local", "dr"], wrapper: true } },
      });
      expect(landofile).toContain("lando-drupal-scaffold {{ recipe.drupal }}");
      expect(landofile).toContain("build:");
      expect(landofile).not.toContain("drupal-scaffold:");
      expect(landofile).not.toContain("arguments: false");
      const previousCwd = process.cwd();
      try {
        process.chdir(appDir);
        const loaded = await Effect.runPromise(
          Effect.flatMap(LandofileService, (service) => service.discover).pipe(
            Effect.map((compiled) => compiled.document),
            Effect.provide(TestLandofileServiceLayer.layer),
          ),
        );
        // App identity and router domain are bound later by the planner, not init.
        expect(loaded.name).toBe("drupal-app");
        const appserver = loaded.services?.[ServiceName.make("appserver")];
        expect(appserver).toMatchObject({ type: "php:8.3", webroot: "web", allowOverride: true });
        expect(appserver?.routes).toEqual([{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }]);
      } finally {
        process.chdir(previousCwd);
      }
      expect(result.stdout).not.toContain("end of life");
      expect(result.stdout).not.toContain("Drupal 12 requires");
    });
  });

  test("selects Drupal 12 and postgres:18 without Drupal 12 notices", async () => {
    await withTempDir(async (dir) => {
      const appDir = join(dir, "drupal-12");
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-12",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-12",
          "--answer=drupal=12",
          "--answer=php=8.5",
          "--answer=database=postgres:18",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { ok: boolean; result: { messages: string[] } };
      expect(output.ok).toBe(true);
      expect(output.result.messages).toEqual([
        "Run 'lando start' to start the stack and scaffold Drupal with project-local Drush.",
      ]);
      const landofile = await Bun.file(join(appDir, ".lando.yml")).text();
      expect(landofile).toContain("lando-drupal-scaffold {{ recipe.drupal }}");
      expect(landofile).toMatch(/drupal:\s*["']?12["']?/);
      expect(landofile).toMatch(/database:\s*["']?postgres:18["']?/);
    });
  });

  test("rejects Drupal 12 with PHP 8.4 at init without writing a Landofile", async () => {
    await withTempDir(async (dir) => {
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-12-php84",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-12-php84",
          "--answer=drupal=12",
          "--answer=php=8.4",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
      expect(result.stdout).toContain("PromptValidationError");
      expect(result.stdout).toContain("Drupal 12 needs PHP 8.5 or newer.");
      expect(await Bun.file(join(dir, "drupal-12-php84", ".lando.yml")).exists()).toBe(false);
    });
  });

  test("rejects Drupal 11 with PHP 8.2 at init without writing a Landofile", async () => {
    await withTempDir(async (dir) => {
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-11-php82",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-11-php82",
          "--answer=drupal=11",
          "--answer=php=8.2",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
      expect(result.stdout).toContain("PromptValidationError");
      expect(result.stdout).toContain("Drupal 11 needs PHP 8.3 or newer.");
      expect(await Bun.file(join(dir, "drupal-11-php82", ".lando.yml")).exists()).toBe(false);
    });
  });

  test("Drupal 12 with default PHP and MariaDB writes PHP 8.5 without compatibility notices", async () => {
    await withTempDir(async (dir) => {
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-12-mariadb",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-12-mariadb",
          "--answer=drupal=12",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { ok: boolean; result: { messages: string[] } };
      expect(output.ok).toBe(true);
      expect(output.result.messages).toEqual([
        "Run 'lando start' to start the stack and scaffold Drupal with project-local Drush.",
      ]);
      const landofile = await Bun.file(join(dir, "drupal-12-mariadb", ".lando.yml")).text();
      expect(landofile).toMatch(/php:\s*["']?8\.5["']?/);
    });
  });

  test("rejects Drupal 12 on postgres:16 at init without writing a Landofile", async () => {
    await withTempDir(async (dir) => {
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-12-pg16",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-12-pg16",
          "--answer=drupal=12",
          "--answer=php=8.5",
          "--answer=database=postgres:16",
          "--answer=testing=true",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
      expect(result.stdout).toContain("PromptValidationError");
      expect(result.stdout).toContain("Drupal 12 needs PostgreSQL 18 or newer.");
      expect(await Bun.file(join(dir, "drupal-12-pg16", ".lando.yml")).exists()).toBe(false);
    });
  });

  test("emits the PHPUnit notice when Drupal 12 opts into testing on postgres:18", async () => {
    await withTempDir(async (dir) => {
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-12-pg18-testing",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-12-pg18-testing",
          "--answer=drupal=12",
          "--answer=database=postgres:18",
          "--answer=testing=true",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { ok: boolean; result: { messages: string[] } };
      expect(output.ok).toBe(true);
      expect(output.result.messages).toContainEqual(
        expect.stringContaining("https://github.com/lando/v4-preview/issues/3596"),
      );
    });
  });

  test("rejects a new Drupal 10 scaffold without writing a Landofile", async () => {
    await withTempDir(async (dir) => {
      const result = await run(
        [
          process.execPath,
          cliEntry,
          "--format=json",
          "init",
          "drupal-10",
          "--recipe=drupal",
          "--no-interactive",
          "--answer=name=drupal-10",
          "--answer=drupal=10",
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
      expect(result.stdout).toContain("RecipePromptValidationError");
      expect(result.stdout).toContain("Choose a supported Drupal major: 11 or 12.");
      expect(await Bun.file(join(dir, "drupal-10", ".lando.yml")).exists()).toBe(false);
    });
  });
});
