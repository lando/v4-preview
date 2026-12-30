import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

test("lint warns once at each expired stock PHP setting, even when workers inherit it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-php-eol-"));
  try {
    await writeFile(join(root, "Dockerfile"), "FROM php:8.1\n");
    await writeFile(
      join(root, ".lando.yml"),
      `name: php-eol
services:
  worker:
    from: legacy
    command: [php, worker.php]
  legacy:
    type: php:8.1
    via: cli
  web:
    type: php:8.2
    via: fpm
  custom:
    type: php:8.1
    image: php:8.1.34-apache-bookworm
  replacement:
    type: php:8.1
    build:
      context: .
`,
    );
    const lintAt = async (instant: string) => {
      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(instant)).pipe(
          Effect.andThen(appConfigLint({ cwd: root })),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
          Effect.provide(TestClock.layer()),
        ),
      );
      expect(result.valid).toBe(true);
      return result.violations.filter(({ rule }) => rule === "service.php-eol");
    };
    const legacyOnly = await lintAt("2026-12-31T00:00:00Z");
    expect(legacyOnly.map(({ path }) => path)).toEqual([["services", "legacy", "type"]]);
    expect(legacyOnly[0]?.suggestion).toContain("php:8.2");
    const warnings = await lintAt("2027-01-01T00:00:00Z");
    expect(warnings.map(({ path }) => path[1]).sort()).toEqual(["legacy", "web"]);
    for (const warning of warnings) {
      expect(warning.severity).toBe("warning");
      expect(warning.suggestion).toContain("php:8.3");
    }
    const expired = await lintAt("2031-01-01T00:00:00Z");
    expect(expired).toHaveLength(2);
    expect(expired[0]?.suggestion).toContain("Check whether");
    expect(expired[0]?.suggestion).not.toContain("php:8.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
