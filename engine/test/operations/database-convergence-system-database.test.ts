import { describe, expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { type DatabaseConnection, PortNumber } from "@lando/sdk/schema";
import type { EnvironmentValueResolverSession, RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import { prepareReconciliation } from "../../src/operations/database-convergence/reconcile.ts";
import { plan, web } from "./start-progress-topology-support.ts";

// Every provider or session call is a defect, so a refusal proves it ran before any contact.
const untouchable = <T extends object>(value: T): T =>
  new Proxy(value, {
    get: (source, property, receiver) => {
      const member = Reflect.get(source, property, receiver);
      return typeof member === "function"
        ? () => Effect.die(new Error(`unexpected call to ${String(property)}`))
        : member;
    },
  });
const provider = untouchable<RuntimeProviderShape>({
  ...TestRuntimeProvider,
  capabilities: { ...TestRuntimeProvider.capabilities, serviceExec: true },
});
const session = untouchable<EnvironmentValueResolverSession>({
  resolveEnvironment: () => Effect.die(new Error("unexpected")),
  resolveSecretFiles: () => Effect.succeed([]),
  resolveBuildSecrets: () => Effect.succeed([]),
});

const { command: _command, sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, ...base } = web;

const prepare = (family: DatabaseConnection["family"], database: string) => {
  const desired: DatabaseConnection = {
    family,
    port: PortNumber.make(5432),
    creds: { user: "app_user", password: "FixturePassword1!", database },
  };
  return Effect.runPromiseExit(
    prepareReconciliation({
      plan,
      service: { ...base, connection: desired },
      provider,
      desired,
      session,
      adminSeedRoot: "/nonexistent",
    }).pipe(Effect.provideService(RedactionService, makeRedactionService())),
  );
};

describe("system database refusal before database contact", () => {
  test.each([
    ["postgres", "template1", "PostgreSQL"],
    ["mysql", "performance_schema", "MySQL"],
    ["mariadb", "mysql", "MariaDB"],
    ["mongodb", "admin", "MongoDB"],
    ["mssql", "Tempdb", "SQL Server"],
  ] as const)("refuses %s %s as an unsafe name", async (family, database, product) => {
    const exit = await prepare(family, database);

    expect(exit).toMatchObject(
      Exit.fail(
        expect.objectContaining({
          _tag: "SqlCredentialTargetError",
          reason: "unsafe-name",
          service: web.name,
          message: expect.stringContaining(`\`${database}\` is a ${product} system database`),
          remediation: expect.stringContaining(`\`creds.database\` under \`services.${web.name}\``),
        }),
      ),
    );
  });

  test("passes an ordinary database name on to the target observation", async () => {
    const exit = await prepare("postgres", "appdb");

    // The fixture service owns no data volume, so the observation that follows the name check refuses it.
    expect(exit).toMatchObject(
      Exit.fail(expect.objectContaining({ _tag: "SqlCredentialTargetError", reason: "unsupported-target" })),
    );
  });
});
