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
  root = await mkdtemp(join(tmpdir(), "lando-tuning-claims-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const lint = async (service: string) => {
  await writeFile(join(root, ".lando.yml"), `name: tuning\nservices:\n  web:\n${service}`);
  const result = await Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.provide(Plugins.layerWith({ app: false, user: false }, bundledPluginModules())),
      Effect.provide(BunFileSystem.layer),
    ),
  );
  return result.violations;
};

describe("service tuning fields on a type that does not support them", () => {
  test.each([
    { field: "cnf", type: "postgres:16", use: "under conf" },
    { field: "cnf", type: "node:22", use: "mysql or mariadb" },
    { field: "conf", type: "mysql:8.4", use: "under cnf" },
    { field: "conf", type: "mariadb:11.4", use: "under cnf" },
    { field: "conf", type: "redis:7", use: "postgres" },
    { field: "extensions", type: "node:22", value: "[soap]", use: "php service" },
    { field: "extensions", type: "postgres:16", value: "[postgis]", use: "php service" },
    { field: "xhprof", type: "node:22", value: "true", use: "php service" },
  ])("refuse $field on $type", async ({ field, type, value = "\n      max_connections: 50", use }) => {
    // Given / When
    const violations = await lint(`    type: ${type}\n    ${field}: ${value}\n`);
    // Then
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "web", field],
        rule: "landofile.service",
        severity: "error",
        suggestion: expect.stringContaining(use),
      }),
    ]);
  });

  test("accept values that ask for nothing", async () => {
    // Given / When / Then
    expect(
      await lint("    type: node:22\n    cnf: {}\n    conf: {}\n    extensions: []\n    xhprof: false\n"),
    ).toEqual([]);
  });
});

test("a [mysqld] section is reported once, at the section", async () => {
  // Given / When
  const violations = await lint(
    "    type: mysql:8.4\n    cnf:\n      mysqld:\n        max_allowed_packet: 256M\n",
  );
  // Then
  expect(violations.map(({ path, reason }) => ({ path, reason }))).toEqual([
    { path: ["services", "web", "cnf", "mysqld"], reason: "settings.nested-map" },
  ]);
});
