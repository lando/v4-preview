import { afterEach, expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { encodeCommandResult, identityRedactor, taggedErrorJson } from "@lando/sdk/command-result";
import { DataTransferError, ProviderConfigError, SqlCommandFailedError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option, Stream } from "effect";
import { checkedSqlExecution } from "../src/checked-execution.ts";
import { SqlEnvironmentSession } from "../src/environment.ts";
import { executeDbCommand } from "../src/execute.ts";
import { DbCommandResult } from "../src/schemas.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";
import { valueResolver } from "./support/value-resolver.ts";

afterEach(cleanupSqlTestDeps);

test.each([{ action: "import" as const }, { action: "seed" as const }])(
  "preserves failed emptiness diagnostics for %j before any mutation",
  async ({ action }) => {
    const harness = makeSqlTestDeps({ password: "count-private" });
    const exit = await Effect.runPromiseExit(
      executeDbCommand(
        {
          ...harness.deps,
          exec: (service, command, env) =>
            command.some((argument) => argument.includes("information_schema.tables"))
              ? sqlResult({
                  exitCode: 23,
                  stdout: "PRIVATE COUNT PAYLOAD",
                  stderr: "count denied for count-private\n",
                })
              : harness.deps.exec(service, command, env),
        },
        { action, file: "dump.sql" },
      ),
    );
    if (!Exit.isFailure(exit)) throw new Error("expected count failure");
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlCommandFailedError);
    expect(error).toMatchObject({ exitCode: 23, stderrTail: "count denied for [redacted]\n" });
    expect(JSON.stringify(error)).not.toContain("PRIVATE COUNT PAYLOAD");
    expect(JSON.stringify(error)).not.toContain("count-private");
    expect(harness.snapshots()).toEqual([]);
    expect(harness.transfers()).toEqual([]);
  },
);

test("preserves a transfer failure as the primary error after recovery capture", async () => {
  const harness = makeSqlTestDeps({ password: "private" });
  const result = await Effect.runPromise(
    executeDbCommand(
      {
        ...harness.deps,
        prepareServiceTransfer: harness.prepareWithDelivery(() =>
          Effect.fail(
            new DataTransferError({
              message: "Database load failed",
              operation: "exec",
              exitCode: 5,
              reason: "provider",
              stderrTail: "load failed: [redacted]",
              remediation: "Fix database credentials or the dump file, then retry import.",
            }),
          ),
        ),
      },
      { action: "import", file: "dump.sql" },
    ).pipe(Effect.result),
  );
  if (result._tag !== "Failure") throw new Error("expected failure");
  expect(result.failure).toMatchObject({
    reason: "provider",
    _tag: "DataTransferError",
    exitCode: 5,
    stderrTail: "load failed: [redacted]",
    recoverySnapshotId: expect.stringMatching(/^snap-/u),
  });
});

test("a failed BACKUP after preparation never copies a stale backup", async () => {
  const harness = makeSqlTestDeps({
    type: "mssql:2022",
    password: "private",
  });
  const calls: string[] = [];
  const exit = await Effect.runPromiseExit(
    executeDbCommand(
      {
        ...harness.deps,
        exec: (service, command, env) => {
          calls.push(command.join(" "));
          return command.some((arg) => arg.startsWith("BACKUP DATABASE"))
            ? sqlResult({
                exitCode: 12,
                stdout: "PRIVATE BACKUP",
                stderr: "backup failed for private\n",
              })
            : harness.deps.exec(service, command, env);
        },
      },
      { action: "export", file: "dump.bak" },
    ),
  );
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(SqlCommandFailedError);
  expect(error).toMatchObject({ exitCode: 12, stderrTail: expect.stringContaining("backup failed") });
  expect(JSON.stringify(error)).not.toContain("PRIVATE BACKUP");
  expect(JSON.stringify(error)).not.toContain("for private");
  expect(calls[0]).toContain("mkdir");
  expect(calls[1]).toContain("BACKUP DATABASE");
  expect(harness.transfers()).toEqual([]);
});

test("a failed RESTORE keeps its primary tag and safe diagnostics beside recovery context in JSON", async () => {
  const harness = makeSqlTestDeps({
    type: "mssql:2022",
    password: "private",
  });
  let uploaded = false;
  const exit = await Effect.runPromiseExit(
    executeDbCommand(
      {
        ...harness.deps,
        prepareServiceTransfer: harness.prepareWithDelivery((spec) =>
          harness.deliver(spec).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                uploaded = true;
              }),
            ),
          ),
        ),
        exec: (service, command, env) =>
          command.some((arg) => arg.startsWith("RESTORE DATABASE"))
            ? Stream.unwrap(
                Effect.sync(() => {
                  expect(uploaded).toBe(true);
                  return sqlResult({
                    exitCode: 17,
                    stdout: "PRIVATE DATABASE",
                    stderr: "restore failed: private\n",
                  });
                }),
              )
            : harness.deps.exec(service, command, env),
      },
      { action: "import", file: "dump.bak" },
    ),
  );
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  const encoded = await Effect.runPromise(
    encodeCommandResult({
      command: "db:import",
      resultSchema: DbCommandResult,
      outcome: { _tag: "failure", error, additionalErrors: [] },
      redactor: identityRedactor,
    }),
  );
  expect(JSON.parse(encoded).error).toMatchObject({
    _tag: "SqlCommandFailedError",
    reason: "exit",
    exitCode: 17,
    stderrTail: expect.stringContaining("restore failed"),
    recoverySnapshotId: expect.stringMatching(/^snap-/u),
  });
  expect(encoded).not.toContain("PRIVATE DATABASE");
  expect(encoded).not.toContain("failed: private");
  expect(harness.snapshots()).toHaveLength(1);
});

test.each([false, true])("SQL capture preserves safe provider cause with live registry=%s", async (live) => {
  const redaction = makeRedactionService();
  const original = new ProviderConfigError({
    providerId: "test",
    operation: "exec",
    message:
      "Cannot connect sql-env-canary sql-token-canary https://user:sql-url-canary@example.test sql-late-canary",
    details: { stderr: "sql-env-canary sql-token-canary" },
    cause: "nested-secret-cause",
    remediation: "Correct the runtime socket and retry.",
  });
  const execution = Stream.unwrap(
    redaction.registerValues(["sql-late-canary"]).pipe(Effect.as(Stream.fail(original))),
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* valueResolver({}).resolver.openSession();
        return yield* checkedSqlExecution(execution, {
          service: "database",
          command: ["sqlcmd"],
          env: { PASSWORD: "sql-env-canary" },
          secrets: {
            substring: ["sql-token-canary", "sql-env-canary", ...(live ? [] : ["sql-late-canary"])],
            wholeToken: [],
          },
        }).pipe(Effect.provideService(SqlEnvironmentSession, session), Effect.result);
      }),
    ).pipe((effect) => (live ? Effect.provideService(effect, RedactionService, redaction) : effect)),
  );
  if (result._tag !== "Failure") throw new Error("expected failure");
  if (!(result.failure instanceof SqlCommandFailedError)) throw new Error("expected SQL command failure");
  expect(result.failure._tag).toBe("SqlCommandFailedError");
  expect(result.failure.exitCode).toBeUndefined();
  expect(result.failure.stderrTail).toBeUndefined();
  expect(result.failure.cause).toMatchObject({
    _tag: "ProviderConfigError",
    remediation: original.remediation,
  });
  expect(result.failure.remediation).toBe(original.remediation);
  const encoded = await Effect.runPromise(
    encodeCommandResult({
      command: "db:import",
      resultSchema: DbCommandResult,
      outcome: { _tag: "failure", error: result.failure, additionalErrors: [] },
      redactor: identityRedactor,
    }),
  );
  for (const secret of [
    "sql-env-canary",
    "sql-token-canary",
    "sql-url-canary",
    "sql-late-canary",
    "nested-secret-cause",
  ]) {
    expect(encoded).not.toContain(secret);
    expect(JSON.stringify(taggedErrorJson(result.failure))).not.toContain(secret);
  }
});

test.each(["import", "seed"] as const)(
  "rejects oversized count output before %s can mutate data",
  async (action) => {
    const harness = makeSqlTestDeps({ password: "private", countStdout: `0${" ".repeat(65536)}` });
    const result = await Effect.runPromise(
      executeDbCommand(harness.deps, { action, file: "dump.sql" }).pipe(Effect.result),
    );
    if (result._tag !== "Failure") throw new Error("Expected stdout limit failure");
    expect(result.failure).toMatchObject({
      _tag: "SqlCommandFailedError",
      reason: "stdout-limit",
      exitCode: 0,
    });
    expect(harness.transfers()).toEqual([]);
    expect(harness.snapshots()).toEqual([]);
  },
);

test("discards large SQL control stdout while checking command completion", async () => {
  const harness = makeSqlTestDeps({ type: "mssql:2022", password: "private" });
  let backup = false;
  await Effect.runPromise(
    executeDbCommand(
      {
        ...harness.deps,
        exec: (service, command, env) => {
          if (command.some((argument) => argument.startsWith("BACKUP DATABASE"))) {
            backup = true;
            return Stream.make(
              { kind: "stdout" as const, chunk: new Uint8Array(16 * 1024 * 1024) },
              { exitCode: 0 },
            );
          }
          return harness.deps.exec(service, command, env);
        },
      },
      { action: "export", file: "dump.bak" },
    ),
  );
  expect(backup).toBe(true);
  expect(harness.reads()).toHaveLength(1);
});
