import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { besidesSecretApprovals } from "../approved-secrets.ts";

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-phpunit-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const lint = (root: string) =>
  Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.map(besidesSecretApprovals),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );

test("reports a warning, not an error, when the container environment shadows phpunit.xml", async () => {
  // Given a PHP service that sets DB_CONNECTION and a phpunit.xml that sets it for tests.
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: phpunit-lint",
        "services:",
        "  appserver:",
        "    type: php:8.3",
        "    environment:",
        "      DB_CONNECTION: mysql",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(root, "phpunit.xml"),
      '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/></php></phpunit>',
    );
    // When lint plans the Landofile.
    const result = await lint(root);
    // Then the shadowed name is a warning that leaves the configuration valid.
    expect(result.valid).toBe(true);
    expect(result.violations).toEqual([
      {
        rule: "service.phpunit-env",
        severity: "warning",
        path: ["services", "appserver", "environment", "DB_CONNECTION"],
        message:
          "phpunit.xml sets DB_CONNECTION for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.",
        suggestion:
          "Move DB_CONNECTION into services.appserver.dotenv.values, which Lando writes to .env where phpunit.xml overrides it, or remove it from the service's environment.",
        scopes: ["effective"],
      },
    ]);
  });
});

test("reports nothing for a service whose planned type is not PHP", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: phpunit-lint-node",
        "services:",
        "  web:",
        "    type: node:22",
        "    environment:",
        "      DB_CONNECTION: mysql",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(root, "phpunit.xml"),
      '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/></php></phpunit>',
    );
    expect((await lint(root)).violations).toEqual([]);
  });
});

test("suggests removing a secret binding instead of moving it into dotenv values", async () => {
  // Given a secret-bound environment value that phpunit.xml also sets.
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: phpunit-lint-secret",
        "services:",
        "  appserver:",
        "    type: php:8.3",
        "    environment:",
        '      DB_CONNECTION: "${secret:DB_CONNECTION}"',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(root, "phpunit.xml"),
      '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/></php></phpunit>',
    );
    // Then the suggestion never asks for a secret to be written to .env.
    expect((await lint(root)).violations).toMatchObject([
      {
        rule: "service.phpunit-env",
        severity: "warning",
        suggestion:
          "Remove DB_CONNECTION from services.appserver.environment, or stop declaring it in phpunit.xml; Lando can't write a secret value into .env.",
      },
    ]);
  });
});

test("reports stock Laravel's empty DB_URL when the environment sets DB_URL", async () => {
  // Given Laravel's stock phpunit.xml declares DB_URL with an empty value and the service sets it.
  await withRoot(async (root) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: phpunit-lint-db-url",
        "services:",
        "  appserver:",
        "    type: php:8.3",
        "    environment:",
        "      DB_URL: mysql://lando:lando@database:3306/laravel-testing",
        "",
      ].join("\n"),
    );
    await writeFile(join(root, "phpunit.xml"), '<phpunit><php><env name="DB_URL" value=""/></php></phpunit>');
    // Then the empty declaration earns exactly one warning for DB_URL.
    const violations = (await lint(root)).violations.filter(
      (violation) => violation.rule === "service.phpunit-env",
    );
    expect(violations).toEqual([
      {
        rule: "service.phpunit-env",
        severity: "warning",
        path: ["services", "appserver", "environment", "DB_URL"],
        message:
          "phpunit.xml sets DB_URL to an empty value for tests, but services.appserver sets it in the container environment, where it wins, so tests read the container's value.",
        suggestion:
          "Move DB_URL into services.appserver.dotenv.values, which Lando writes to .env where phpunit.xml overrides it, or remove it from the service's environment.",
        scopes: ["effective"],
      },
    ]);
  });
});
