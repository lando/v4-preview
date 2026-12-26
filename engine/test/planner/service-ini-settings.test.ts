import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-ini-settings-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const lint = async (service: string) => {
  await writeFile(join(root, ".lando.yml"), `name: settings\nservices:\n  appserver:\n${service}`);
  const result = await Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.provide(Plugins.layerWith({ app: false, user: false }, bundledPluginModules())),
    ),
  );
  return result.violations.map(({ path, rule, reason, message }) => ({ path, rule, reason, message }));
};

describe("service ini settings", () => {
  test("refuse ini on a type that does not render INI settings", async () => {
    // Given / When
    const violations = await lint("    type: nginx\n    ini:\n      memory_limit: 1G\n");
    // Then
    expect(violations).toEqual([
      {
        path: ["services", "appserver", "ini"],
        rule: "landofile.service",
        reason: undefined,
        message: "Service appserver sets ini, but its type does not render INI settings.",
      },
    ]);
  });

  test("accept an empty ini map on any type", async () => {
    // Given / When / Then
    expect(await lint("    type: nginx\n    ini: {}\n")).toEqual([]);
  });

  test("report a nested ini map with its dotted key and selector", async () => {
    // Given / When
    const violations = await lint("    type: php:8.3\n    ini:\n      date:\n        timezone: UTC\n");
    // Then
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "appserver", "ini", "date"],
        reason: "settings.nested-map",
      }),
    ]);
    expect(violations[0]?.message).toContain(`'services.<service>.ini["date.timezone"]'`);
  });

  test("accept a !reset directive on an inherited ini key", async () => {
    // Given: a local layer removes a key the base layer sets.
    await writeFile(
      join(root, ".lando.local.yml"),
      "services:\n  appserver:\n    ini:\n      memory_limit: !reset\n",
    );
    // When
    const violations = await lint(
      "    type: php:8.3\n    ini:\n      memory_limit: 1G\n      date.timezone: UTC\n",
    );
    // Then
    expect(violations).toEqual([]);
  });

  test("report PHP ini values at their directive paths", async () => {
    // Given / When
    const violations = await lint(
      "    type: php:8.3\n    xdebug: true\n    ini:\n      xdebug.mode: profile\n      memory_limit: [1G, 2G]\n",
    );
    // Then
    expect(violations.map(({ path, rule, reason }) => ({ path, rule, reason }))).toEqual([
      {
        path: ["services", "appserver", "ini", "memory_limit"],
        rule: "landofile.service",
        reason: "settings.not-repeatable",
      },
      {
        path: ["services", "appserver", "ini", "xdebug.mode"],
        rule: "landofile.service",
        reason: "settings.managed-key",
      },
    ]);
  });

  test("report a mount that hides the generated file under the service rule", async () => {
    // Given / When
    const violations = await lint(
      "    type: php:8.3\n    mounts: ['./conf:/usr/local/etc/php/conf.d']\n    ini:\n      memory_limit: 1G\n",
    );
    // Then
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "appserver", "ini"],
        rule: "landofile.service",
        reason: "settings.reserved-mount",
      }),
    ]);
  });
});
