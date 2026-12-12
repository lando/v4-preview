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
      expect(landofile).toContain("webroot: web");
      expect(landofile).toContain("allowOverride: true");
      expect(landofile).toContain("- :drupal-local\n      - drush");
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
        // App identity and proxy domain are bound later by the planner, not init.
        expect(loaded.name).toBe("drupal-app");
        expect(loaded.services?.[ServiceName.make("appserver")]?.routes).toEqual([
          { hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" },
        ]);
      } finally {
        process.chdir(previousCwd);
      }
      expect(landofile).toContain('hostname: "{{ app.name }}.{{ proxy.defaultDomain }}"');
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

  test("accepts Drupal 12 with PHP 8.4 at init", async () => {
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

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { ok: boolean; result: { messages: string[] } };
      expect(output.ok).toBe(true);
      expect(output.result.messages).toContain(
        "Drupal 12 requires PHP 8.5 or newer. Set recipe.options.php to 8.5 or 8.6 in .lando.yml.",
      );
      const landofile = await Bun.file(join(dir, "drupal-12-php84", ".lando.yml")).text();
      expect(landofile).toContain("lando-drupal-scaffold {{ recipe.drupal }}");
      expect(landofile).toMatch(/drupal:\s*["']?12["']?/);
    });
  });

  test("Drupal 12 with MariaDB omits the PostgreSQL notice", async () => {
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
          "--answer=php=8.5",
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
    });
  });

  test("emits the Drupal 12 PostgreSQL notice for postgres:16", async () => {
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
        ],
        dir,
        { LANDO_USER_DATA_ROOT: join(dir, "lando-data") },
      );

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { ok: boolean; result: { messages: string[] } };
      expect(output.ok).toBe(true);
      expect(output.result.messages).toEqual([
        "Run 'lando start' to start the stack and scaffold Drupal with project-local Drush.",
        "Drupal 12 requires PostgreSQL 18 or newer. Set database to postgres:18.",
      ]);
    });
  });

  test("emits the Drupal 10 end-of-life notice", async () => {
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

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { ok: boolean; result: { messages: string[] } };
      expect(output.ok).toBe(true);
      expect(output.result.messages).toContain(
        "Drupal 10 reached end of life on 2026-12-11. Prefer a supported Drupal major for new projects.",
      );
      expect(output.result.messages).not.toContain(
        "Drupal 12 requires PHP 8.5 or newer. Set recipe.options.php to 8.5 or 8.6 in .lando.yml.",
      );
      const landofile = await Bun.file(join(dir, "drupal-10", ".lando.yml")).text();
      expect(landofile).toContain("lando-drupal-scaffold {{ recipe.drupal }}");
      expect(landofile).toMatch(/drupal:\s*["']?10["']?/);
    });
  });
});
