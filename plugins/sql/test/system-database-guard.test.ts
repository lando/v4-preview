import { afterEach, expect, test } from "bun:test";
import { type DatabaseConnection, PortNumber } from "@lando/sdk/schema";
import { Effect } from "effect";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

const connection = (family: DatabaseConnection["family"], database: string): DatabaseConnection => ({
  family,
  port: PortNumber.make(family === "mongodb" ? 27017 : 3306),
  creds: { user: "lando", password: "secret", database },
});

test.each([
  ["reset", "mysql:8.0", "mysql", "mysql"],
  ["reset", "mongodb", "mongodb", "admin"],
  ["import", "mariadb", "mariadb", "information_schema"],
  ["import", "mongodb", "mongodb", "local"],
  ["seed", "mariadb", "mariadb", "mysql"],
  ["seed-from-app", "postgres", "postgres", "template1"],
  ["seed-from-path", "mongodb", "mongodb", "config"],
] as const)(
  "refuses %s into the %s (%s) system database %s before touching the service",
  async (command, type, family, database) => {
    const harness = makeSqlTestDeps({ password: "secret", type, connection: connection(family, database) });
    const input = {
      reset: { action: "reset" },
      import: { action: "import", file: "dump.sql" },
      seed: { action: "seed", file: "dump.sql" },
      "seed-from-app": { action: "seed", fromApp: "upstream" },
      "seed-from-path": { action: "seed", fromPath: "/srv/upstream" },
    } as const;

    const error = await Effect.runPromise(
      executeDbCommand(harness.deps, { ...input[command], yes: true }).pipe(Effect.flip),
    );

    expect(error).toMatchObject({
      _tag: "SqlCredentialTargetError",
      reason: "unsafe-name",
      remediation: expect.stringMatching(
        /`creds\.database` under `services\.database`.* Then run `lando start` to apply it\.$/u,
      ),
    });
    expect(harness.execs()).toEqual([]);
    expect(harness.snapshots()).toEqual([]);
  },
);
