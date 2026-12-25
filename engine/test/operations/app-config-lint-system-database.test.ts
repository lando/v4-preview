import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const lint = async (landofile: readonly string[]) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-system-db-"));
  try {
    await writeFile(join(root, ".lando.yml"), [...landofile, ""].join("\n"));
    return await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(
        Effect.provide(PluginRegistryLayer.layer),
        Effect.provide(BunFileSystem.layer),
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("reports an authored system database at creds.database with the refusal's remediation", async () => {
  const result = await lint([
    "name: shop",
    "services:",
    "  db:",
    "    type: mongodb",
    "    creds:",
    "      database: admin",
  ]);

  expect(result.valid).toBe(false);
  expect(result.violations).toEqual([
    {
      rule: "service.system-database",
      severity: "error",
      path: ["services", "db", "creds", "database"],
      message: "`admin` is a MongoDB system database, so Lando does not use it as the app's database.",
      suggestion:
        "Set `creds.database` under `services.db` to a name that is not a MongoDB system database (admin, config, local).",
      scopes: ["effective"],
    },
  ]);
});

test("stays quiet for an app named after a system database, which defaults to a _db name", async () => {
  const result = await lint(["name: mysql", "services:", "  db:", "    type: mariadb"]);

  expect(result.violations.filter((violation) => violation.rule === "service.system-database")).toEqual([]);
});
