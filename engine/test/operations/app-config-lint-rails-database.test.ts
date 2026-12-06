import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-rails-db-"));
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

const writeDatabaseYml = async (root: string, content: string): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "config", "database.yml"), content);
};

test("reports warnings without invalidating the config when a Rails service sets DATABASE_URL or RAILS_ENV=development", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: rails-lint-shadow",
        "services:",
        "  web:",
        "    type: ruby:3.3",
        "    framework: rails",
        "    environment:",
        "      DATABASE_URL: postgresql://lando:lando@database:5432/app_development",
        "      RAILS_ENV: development",
        "  database:",
        "    type: postgres",
        "    creds:",
        "      database: app_development",
        "",
      ].join("\n"),
    );
    await writeDatabaseYml(
      root,
      [
        "default: &default",
        "  adapter: postgresql",
        "development:",
        "  <<: *default",
        "  database: app_development",
        "test:",
        "  <<: *default",
        "  database: app_test",
        "",
      ].join("\n"),
    );

    const result = await lint(root);
    expect(result.valid).toBe(true);
    expect(result.violations).toEqual([
      {
        rule: "service.rails-database",
        severity: "warning",
        path: ["services", "web", "environment", "DATABASE_URL"],
        message:
          "config/database.yml configures a test database, but services.web sets DATABASE_URL in the container environment, which Active Record merges into every environment including test.",
        suggestion:
          "Remove DATABASE_URL from services.web.environment and pass PGHOST, PGPORT, PGUSER, and PGPASSWORD instead so Active Record keeps development and test databases separate.",
        scopes: ["effective"],
      },
      {
        rule: "service.rails-database",
        severity: "warning",
        path: ["services", "web", "environment", "RAILS_ENV"],
        message:
          'services.web exports RAILS_ENV=development in the container environment, which prevents test/test_helper.rb and RSpec\'s rails_helper.rb (ENV["RAILS_ENV"] ||= "test") from selecting test on direct test boots.',
        suggestion:
          "Remove RAILS_ENV from services.web.environment; Rails defaults to development when RAILS_ENV is unset.",
        scopes: ["effective"],
      },
    ]);
  });
});

test("reports a warning when config/database.yml uses a different PostgreSQL development database than services.database.creds.database", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: rails-lint-mismatch",
        "services:",
        "  web:",
        "    type: ruby:3.3",
        "    framework: rails",
        "  database:",
        "    type: postgres",
        "    creds:",
        "      database: app_development",
        "",
      ].join("\n"),
    );
    await writeDatabaseYml(
      root,
      [
        "default: &default",
        "  adapter: postgresql",
        "development:",
        "  <<: *default",
        "  database: acme_development",
        "test:",
        "  <<: *default",
        "  database: acme_test",
        "",
      ].join("\n"),
    );

    const result = await lint(root);
    expect(result.valid).toBe(true);
    expect(result.violations).toEqual([
      {
        rule: "service.rails-database",
        severity: "warning",
        path: ["services", "database", "creds", "database"],
        message:
          "config/database.yml uses PostgreSQL database acme_development for development, while services.database defaults to app_development, so lando psql and lando db:* will target app_development instead.",
        suggestion:
          "Set services.database.creds.database to acme_development (or update config/database.yml) so Lando database commands target your Rails development database.",
        scopes: ["effective"],
      },
    ]);
  });
});

test("stays silent for a non-Rails Ruby service and for an aligned Rails app", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: ruby-non-rails",
        "services:",
        "  web:",
        "    type: ruby:3.3",
        "    environment:",
        "      DATABASE_URL: postgresql://lando:lando@database:5432/app_development",
        "      RAILS_ENV: development",
        "  database:",
        "    type: postgres",
        "",
      ].join("\n"),
    );
    await writeDatabaseYml(
      root,
      "development:\n  adapter: postgresql\n  database: app_development\ntest:\n  adapter: postgresql\n  database: app_test\n",
    );
    expect((await lint(root)).violations).toEqual([]);
  });
});
