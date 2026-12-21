import { afterEach, describe, expect, test } from "bun:test";
import { encodeCommandResult, identityRedactor } from "@lando/sdk/command-result";
import { CommandConfirmationError, SqlServiceAmbiguousError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, CommandResultEnvelope, ServiceName, SnapshotInfo } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Cause, DateTime, Effect, Exit, Option, Schema } from "effect";

import { type DbCommandInput, dbCommandRedactionTokens, executeDbCommand } from "../src/run.ts";
import { DbCommandResult } from "../src/schemas.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";
import { sourcePlan } from "./support/source-plan.ts";

afterEach(cleanupSqlTestDeps);

const decodeEnvelope = (encoded: string) =>
  Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(encoded));

const successInputs: ReadonlyArray<{ readonly command: string; readonly input: DbCommandInput }> = [
  { command: "db:export", input: { action: "export", yes: false } },
  { command: "db:import", input: { action: "import", file: "dump.sql.gz", yes: true } },
  { command: "db:snapshot", input: { action: "snapshot", label: "before-change", yes: false } },
  { command: "db:snapshots", input: { action: "snapshots", yes: false } },
  { command: "db:snapshots:prune", input: { action: "prune", preview: true, yes: false } },
  { command: "db:restore", input: { action: "restore", snapshotId: "before-change", yes: true } },
  { command: "db:reset", input: { action: "reset", yes: true } },
  { command: "db:seed", input: { action: "seed", file: "dump.sql.gz", yes: false } },
];

describe("db command machine output", () => {
  test("preserves app seed source diagnostics in the machine error", async () => {
    // Given: a source database from a different family.
    const harness = makeSqlTestDeps({
      password: "target-secret",
      appliedPlans: Effect.succeed([sourcePlan("/shop", "postgres:16")]),
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(executeDbCommand(harness.deps, { action: "seed", fromApp: "shop", yes: false })),
    );
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    // When: the real command failure is encoded for machine consumers.
    const encoded = await Effect.runPromise(
      encodeCommandResult({
        command: "db:seed",
        resultSchema: DbCommandResult,
        outcome: { _tag: "failure", error, additionalErrors: [] },
        redactor: identityRedactor,
      }),
    );
    // Then: source context, the tag, and remediation survive without credentials.
    expect(decodeEnvelope(encoded).error).toMatchObject({
      _tag: "SqlSeedSourceError",
      sourceApp: "shop",
      sourceRoot: "/shop",
      sourceService: "database",
      sourceFamily: "postgres",
      targetFamily: "mysql",
      message: expect.any(String),
      remediation: expect.stringContaining("same family"),
    });
    expect(encoded).not.toContain("source-secret");
    expect(encoded).not.toContain("target-secret");
  });

  test("preserves lando in export file paths when it is not a connection password", async () => {
    const harness = makeSqlTestDeps({ password: "export-credential" });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        executeDbCommand(harness.deps, {
          action: "export",
          file: "backups/lando Drupal backup with spaces.sql",
          yes: true,
        }),
      ),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected export success");

    const tokens = dbCommandRedactionTokens(exit.value);
    expect(tokens).not.toContain("lando");
    expect(tokens).toContain("export-credential");
    const encoded = await Effect.runPromise(
      encodeCommandResult({
        command: "db:export",
        resultSchema: DbCommandResult,
        outcome: { _tag: "success", value: exit.value },
        redactor: createRedactor("secrets", { values: tokens }),
      }),
    );
    expect(decodeEnvelope(encoded).result).toMatchObject({ file: exit.value.file });
    expect(encoded).not.toContain("[redacted]");
  });

  test("omits published default SQL passwords from command redaction tokens", async () => {
    for (const authored of [
      { creds: { password: "lando" } },
      { creds: { rootPassword: "lando" } },
      { environment: { MYSQL_PASSWORD: "lando" } },
      { environment: { MYSQL_ROOT_PASSWORD: "lando" } },
    ]) {
      const harness = makeSqlTestDeps({ password: "lando" });
      const landofile = {
        ...harness.deps.landofile,
        services: { database: { type: "mysql:8.0", ...authored } },
      };
      const exit = await Effect.runPromiseExit(
        Effect.scoped(executeDbCommand({ ...harness.deps, landofile }, { action: "export", yes: true })),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isFailure(exit)) throw new Error("expected export success");
      expect(dbCommandRedactionTokens(exit.value)).not.toContain("lando");
    }
  });

  test("omits published default root password from command redaction tokens", async () => {
    const harness = makeSqlTestDeps({ password: "lando", rootPassword: "lando" });
    const landofile = {
      ...harness.deps.landofile,
      services: { database: { type: "mysql:8.0" } },
    };
    const exit = await Effect.runPromiseExit(
      Effect.scoped(executeDbCommand({ ...harness.deps, landofile }, { action: "export", yes: true })),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected export success");
    expect(dbCommandRedactionTokens(exit.value)).not.toContain("lando");
  });

  test("continues masking configured passwords in export file paths", async () => {
    const secret = "private-password";
    const harness = makeSqlTestDeps({ password: secret });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(executeDbCommand(harness.deps, { action: "export", file: `${secret}.sql`, yes: true })),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected export success");

    const encoded = await Effect.runPromise(
      encodeCommandResult({
        command: "db:export",
        resultSchema: DbCommandResult,
        outcome: { _tag: "success", value: exit.value },
        redactor: createRedactor("secrets", { values: dbCommandRedactionTokens(exit.value) }),
      }),
    );
    expect(encoded).not.toContain(secret);
    expect(decodeEnvelope(encoded).result).toMatchObject({ file: expect.stringContaining("[redacted]") });
  });
  test("encodes every command result through the spec redactionTokens hook", async () => {
    const secret = "s3cret-pass";

    for (const { command, input } of successInputs) {
      const harness = makeSqlTestDeps({ password: secret });
      const exit = await Effect.runPromiseExit(Effect.scoped(executeDbCommand(harness.deps, input)));
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isFailure(exit)) throw new Error(`expected ${command} success`);

      const tokens = dbCommandRedactionTokens(exit.value);
      expect(tokens).toContain(secret);

      const encoded = await Effect.runPromise(
        encodeCommandResult({
          command,
          resultSchema: DbCommandResult,
          outcome: { _tag: "success", value: exit.value },
          redactor: createRedactor("secrets", { values: tokens }),
        }),
      );
      const envelope = decodeEnvelope(encoded);
      expect(envelope.apiVersion).toBe("v4");
      expect(envelope.command).toBe(command);
      expect(envelope.ok).toBe(true);
      expect(envelope.result).toMatchObject({ service: "database", family: "mysql" });
      expect(encoded).not.toContain(secret);
      expect(encoded).not.toContain("redactionTokens");
    }
  });

  test("encodes ambiguous-service and confirm-required failures with tags", async () => {
    const ambiguous = await Effect.runPromise(
      encodeCommandResult({
        command: "db:import",
        resultSchema: DbCommandResult,
        outcome: {
          _tag: "failure",
          additionalErrors: [],
          error: new SqlServiceAmbiguousError({
            message: "Multiple SQL services are available.",
            available: ["analytics", "database"],
            remediation: "Pass --service <name>.",
          }),
        },
        redactor: identityRedactor,
      }),
    );
    const harness = makeSqlTestDeps({ password: "test-password" });
    const denied = await Effect.runPromiseExit(
      Effect.scoped(executeDbCommand(harness.deps, { action: "reset", yes: false })),
    );
    expect(Exit.isFailure(denied)).toBe(true);
    if (!Exit.isFailure(denied)) throw new Error("expected tagged reset confirmation failure");
    const deniedError = Option.getOrUndefined(Cause.findErrorOption(denied.cause));
    expect(deniedError).toBeInstanceOf(CommandConfirmationError);
    if (deniedError === undefined) throw new Error("expected tagged reset confirmation failure");
    const confirm = await Effect.runPromise(
      encodeCommandResult({
        command: "db:reset",
        resultSchema: DbCommandResult,
        outcome: { _tag: "failure", error: deniedError, additionalErrors: [] },
        redactor: identityRedactor,
      }),
    );

    const ambiguousEnvelope = decodeEnvelope(ambiguous);
    const confirmEnvelope = decodeEnvelope(confirm);
    expect(ambiguousEnvelope.ok).toBe(false);
    expect(confirmEnvelope.ok).toBe(false);
    expect(ambiguousEnvelope.error?._tag).toBe("SqlServiceAmbiguousError");
    expect(confirmEnvelope.error).toMatchObject({
      _tag: "CommandConfirmationError",
      reason: "declined",
    });
    expect(confirmEnvelope.error?.message).toContain("Reset will destroy data in database.");
    expect(confirmEnvelope.error?.message).toContain("reset database (destructive)");
  });

  test("redacts confirmation step text in the machine error", async () => {
    const secret = "private-target";
    const encoded = await Effect.runPromise(
      encodeCommandResult({
        command: "db:reset",
        resultSchema: DbCommandResult,
        outcome: {
          _tag: "failure",
          additionalErrors: [],
          error: new CommandConfirmationError({
            reason: "declined",
            message: `Reset will destroy data in ${secret}. Steps: reset ${secret} (destructive).`,
            remediation: "Review the listed steps before using --yes.",
          }),
        },
        redactor: createRedactor("secrets", { values: [secret] }),
      }),
    );
    const envelope = decodeEnvelope(encoded);
    expect(encoded).not.toContain(secret);
    expect(envelope.error?.message).toContain("[redacted]");
  });

  test("preserves snapshot recovery metadata in machine output", async () => {
    // Given
    const snapshot = SnapshotInfo.make({
      id: "snap-before-upgrade",
      store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
      digest: "sha256:test",
      sizeBytes: 1_572_864,
      createdAt: DateTime.makeUnsafe("2026-09-11T10:00:00Z"),
      label: "before-upgrade",
      owner: {
        appRoot: AbsolutePath.make("/workspace/sql-app"),
        ownerKey: "owner:sql-app",
        repoGroupKey: "repository:sql-app",
      },
      metadata: {
        service: ServiceName.make("database"),
        volumeInstanceId: "volume-instance:database",
        family: "mysql",
        version: "8.4",
        imageIdentity: "sha256:mysql-runtime",
        recoveryReason: "manual",
      },
    });

    // When
    const encoded = await Effect.runPromise(
      encodeCommandResult({
        command: "db:snapshots",
        resultSchema: DbCommandResult,
        outcome: { _tag: "success", value: { service: "database", snapshots: [snapshot], steps: [] } },
        redactor: identityRedactor,
      }),
    );
    const envelope = decodeEnvelope(encoded);

    // Then
    expect(envelope.result).toMatchObject({
      snapshots: [
        {
          id: "snap-before-upgrade",
          sizeBytes: 1_572_864,
          label: "before-upgrade",
          owner: {
            appRoot: "/workspace/sql-app",
            ownerKey: "owner:sql-app",
            repoGroupKey: "repository:sql-app",
          },
          metadata: {
            version: "8.4",
            recoveryReason: "manual",
          },
        },
      ],
    });
  });
});
