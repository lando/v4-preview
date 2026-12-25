import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-cnf-settings-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const lint = async (service: string) => {
  await writeFile(join(root, ".lando.yml"), `name: settings\nservices:\n  db:\n${service}`);
  const result = await Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.provide(Plugins.layerWith({ app: false, user: false }, bundledPluginModules())),
      Effect.provide(BunFileSystem.layer),
    ),
  );
  return {
    valid: result.valid,
    violations: result.violations.map(({ path, rule, reason, severity, source }) => ({
      path: path.slice(2),
      rule,
      reason,
      severity,
      file: source !== undefined && "file" in source ? source.file?.split("/").at(-1) : undefined,
    })),
  };
};

const error = (path: ReadonlyArray<string>, reason: string | undefined, file = ".lando.yml") => ({
  path,
  rule: "landofile.service",
  reason,
  severity: "error",
  file,
});

describe("service cnf settings", () => {
  test.each(["mysql:8.4", "mariadb:11.4"])("accept server options on %s", async (type) => {
    // Given / When / Then
    expect(
      await lint(`    type: ${type}\n    cnf:\n      max_allowed_packet: 256M\n      sql_mode: ""\n`),
    ).toEqual({ valid: true, violations: [] });
  });

  test.each(["mysql:8.4", "mariadb:11.4"])("report every mistake at its own option on %s", async (type) => {
    // Given / When
    const { violations } = await lint(
      `    type: ${type}\n    cnf:\n      port: 3307\n      log_bin: "OFF"\n      init_connect: "a\\nb"\n`,
    );
    // Then
    expect(violations).toEqual(
      expect.arrayContaining([
        error(["cnf", "port"], "settings.managed-key"),
        error(["cnf", "log_bin"], "settings.value"),
        error(["cnf", "init_connect"], "settings.unrepresentable"),
      ]),
    );
    expect(violations).toHaveLength(3);
  });

  test("name the file behind each spelling when layers disagree", async () => {
    // Given: a local layer spells the option with dashes, so it does not replace the base value.
    await writeFile(
      join(root, ".lando.local.yml"),
      "services:\n  db:\n    cnf:\n      max-allowed-packet: 1G\n",
    );
    // When
    const { violations } = await lint("    type: mysql:8.4\n    cnf:\n      max_allowed_packet: 16M\n");
    // Then
    expect(violations).toEqual(
      expect.arrayContaining([
        error(["cnf", "max_allowed_packet"], "settings.not-repeatable"),
        error(["cnf", "max-allowed-packet"], "settings.not-repeatable", ".lando.local.yml"),
      ]),
    );
  });

  test("report a mount that hides the option file", async () => {
    // Given / When
    const { violations } = await lint(
      "    type: mysql:8.4\n    mounts: ['./conf:/etc/mysql']\n    cnf:\n      max_connections: 50\n",
    );
    // Then
    expect(violations).toEqual([expect.objectContaining(error(["cnf"], "settings.reserved-mount"))]);
  });

  test("report MYSQL_HOME from an env file", async () => {
    // Given
    await writeFile(join(root, "db.env"), "MYSQL_HOME=/opt/mysql\n");
    // When
    const { violations } = await lint(
      "    type: mysql:8.4\n    env_file: [db.env]\n    cnf:\n      max_connections: 50\n",
    );
    // Then
    expect(violations.map(({ path }) => path)).toEqual([["environment", "MYSQL_HOME"]]);
  });

  test.each(["mysql:8.4", "mariadb:11.4"])("warn about options fixed at creation on %s", async (type) => {
    // Given / When
    const result = await lint(
      `    type: ${type}\n    cnf:\n      lower-case-table-names: 1\n      innodb_page_size: 32k\n`,
    );
    // Then
    const warning = (key: string) => ({
      path: ["cnf", key],
      rule: "service.settings",
      reason: "settings.fixed-at-creation",
      severity: "warning",
      file: ".lando.yml",
    });
    expect(result).toEqual({
      valid: true,
      violations: expect.arrayContaining([warning("lower-case-table-names"), warning("innodb_page_size")]),
    });
    expect(result.violations).toHaveLength(2);
  });
});
