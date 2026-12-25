import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-framework-env-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const lint = (root: string) =>
  Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );

test("reports service.framework-env warnings without invalidating the config for Django, Flask, Node, and Symfony", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: framework-env-lint",
        "services:",
        "  django:",
        "    type: python:3.12",
        "    framework: django",
        "    environment:",
        "      DJANGO_SETTINGS_MODULE: config.settings",
        "  flask:",
        "    type: python:3.12",
        "    framework: flask",
        "    environment:",
        "      FLASK_APP: app",
        "  api:",
        "    type: node:22",
        "    environment:",
        "      NODE_ENV: development",
        "  symfony:",
        "    type: php:8.3",
        "    environment:",
        "      DATABASE_URL: postgresql://lando:lando@database:5432/app",
        "",
      ].join("\n"),
    );
    await writeFile(join(root, "pytest.ini"), "[pytest]\nDJANGO_SETTINGS_MODULE = mysite.test_settings\n");
    await writeFile(join(root, ".flaskenv"), "FLASK_APP=wsgi:app\n");
    await writeFile(
      join(root, ".env.test"),
      "KERNEL_CLASS='App\\Kernel'\nDATABASE_URL=\"sqlite:///%kernel.project_dir%/var/test.db\"\n",
    );

    const result = await lint(root);
    expect(result.valid).toBe(true);
    const frameworkFindings = result.violations.filter((v) => v.rule === "service.framework-env");
    expect(frameworkFindings).toEqual([
      expect.objectContaining({
        rule: "service.framework-env",
        reason: "django-settings-module",
        severity: "warning",
        path: ["services", "django", "environment", "DJANGO_SETTINGS_MODULE"],
      }),
      expect.objectContaining({
        rule: "service.framework-env",
        reason: "flask-app",
        severity: "warning",
        path: ["services", "flask", "environment", "FLASK_APP"],
      }),
      expect.objectContaining({
        rule: "service.framework-env",
        reason: "node-env-development",
        severity: "warning",
        path: ["services", "api", "environment", "NODE_ENV"],
      }),
      expect.objectContaining({
        rule: "service.framework-env",
        reason: "php-test-database-url",
        severity: "warning",
        path: ["services", "symfony", "environment", "DATABASE_URL"],
      }),
    ]);
  });
});

test("reports no service.framework-env warnings when framework env vars are omitted or clean", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: framework-env-clean",
        "services:",
        "  django:",
        "    type: python:3.12",
        "    framework: django",
        "  api:",
        "    type: node:22",
        "  symfony:",
        "    type: php:8.3",
        "    environment:",
        "      DATABASE_URL: postgresql://lando:lando@database:5432/app",
        "",
      ].join("\n"),
    );
    await writeFile(join(root, "pytest.ini"), "[pytest]\nDJANGO_SETTINGS_MODULE = mysite.test_settings\n");
    await writeFile(join(root, ".env.test"), "KERNEL_CLASS='App\\Kernel'\nAPP_SECRET='$ecretf0rt3st'\n");

    const result = await lint(root);
    expect(result.valid).toBe(true);
    expect(result.violations.filter((v) => v.rule === "service.framework-env")).toEqual([]);
  });
});
