import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { annotateFailureRole } from "@lando/sdk/command-result";
import { DataTransferError, SqlCommandFailedError, SqlDumpIncompatibleError } from "@lando/sdk/errors";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { DbCommandInput, SqlCommandDeps } from "../src/command-types.ts";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";
import { MARIADB_10_11 } from "./support/mysql-servers.ts";
import type { SqlTestOptions } from "./support/types.ts";

afterEach(cleanupSqlTestDeps);

const dumpWith = (collation: string) => `CREATE TABLE t (a int) COLLATE=${collation};\n`;
const setup = async (dump: string, options: Partial<SqlTestOptions> = {}) => {
  const harness = makeSqlTestDeps({
    type: "mariadb:10.11",
    observedVersion: "10.11.20-MariaDB",
    password: "secret",
    ...options,
  });
  await writeFile(join(harness.root, "dump.sql"), dump);
  return harness;
};
const run = (deps: SqlCommandDeps, action: "import" | "seed", input: Partial<DbCommandInput> = {}) =>
  Effect.runPromiseExit(Effect.scoped(executeDbCommand(deps, { action, file: "dump.sql", ...input })));
const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

test.each(["import", "seed"] as const)(
  "%s reports a replaced collation before anything loads",
  async (action) => {
    const harness = await setup(dumpWith("utf8mb4_0900_ai_ci"));
    const order: string[] = [];
    const exit = await run(
      {
        ...harness.deps,
        publish: (event) =>
          Effect.sync(() => {
            if (event._tag === "message.warn") order.push(JSON.stringify(event.context));
          }),
        snapshot: (store, options) =>
          Effect.sync(() => order.push("snapshot")).pipe(
            Effect.andThen(harness.deps.snapshot(store, options)),
          ),
        prepareServiceTransfer: harness.prepareWithDelivery((spec) =>
          Effect.sync(() => order.push("load")).pipe(Effect.andThen(harness.deliver(spec))),
        ),
      },
      action,
    );
    const pair = { from: "utf8mb4_0900_ai_ci", to: "utf8mb4_uca1400_nopad_ai_ci", basis: "alias" };
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    expect(exit.value).toMatchObject({ dumpAdjustments: [{ kind: "collation", ...pair, count: 1 }] });
    expect(order).toEqual([
      JSON.stringify({ service: "database", ...pair, count: "1" }),
      ...(action === "import" ? ["snapshot"] : []),
      "load",
    ]);
  },
);

test.each(["import", "seed"] as const)("%s says once where it stopped changing the dump", async (action) => {
  const dump = `SELECT 1;\nCALL secret('value');\nCALL p();\n${dumpWith("utf8mb4_0900_ai_ci")}`;
  const harness = await setup(dump);
  const order: unknown[] = [];
  const exit = await run(
    {
      ...harness.deps,
      publish: (event) =>
        Effect.sync(() => {
          if (event._tag === "message.warn") order.push(event);
        }),
      prepareServiceTransfer: harness.prepareWithDelivery((spec) =>
        Effect.sync(() => order.push("load")).pipe(Effect.andThen(harness.deliver(spec))),
      ),
    },
    action,
  );
  if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
  expect(exit.value).not.toHaveProperty("dumpAdjustments");
  expect(order).toEqual([
    expect.objectContaining({
      code: "LANDO_DUMP_ADJUSTMENTS_STOPPED",
      context: { service: "database", reason: "unknown-statement", byte: "11" },
    }),
    "load",
  ]);
  expect(JSON.stringify(order)).not.toContain("secret");
});

test("an import with no close collation stops before the snapshot", async () => {
  const harness = await setup(dumpWith("utf8mb4_ja_0900_as_cs"));
  const error = failureOf(await run(harness.deps, "import"));
  expect(error).toBeInstanceOf(SqlDumpIncompatibleError);
  expect(error).toMatchObject({
    feature: "collation",
    missing: "utf8mb4_ja_0900_as_cs",
    reason: "unsupported",
  });
  expect(harness.snapshots()).toEqual([]);
  expect(harness.transfers()).toEqual([]);
});

test("a seed with no close collation leaves the volume ready to seed", async () => {
  const harness = await setup(dumpWith("utf8mb4_ja_0900_as_cs"));
  expect(failureOf(await run(harness.deps, "seed"))).toBeInstanceOf(SqlDumpIncompatibleError);
  await writeFile(join(harness.root, "dump.sql"), dumpWith("utf8mb4_unicode_520_ci"));
  const exit = await run(harness.deps, "seed");
  expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ seedStatus: "seeded" });
});

const asking = (command: ReadonlyArray<string>) => command.join(" ").includes("APPLICABILITY");

test("a failed collation query keeps its evidence and never opens stdin", async () => {
  const harness = await setup("");
  let opened = false;
  const exit = await run(
    {
      ...harness.deps,
      exec: (service, command, env) =>
        asking(command)
          ? sqlResult({ exitCode: 7, stdout: "", stderr: "server has gone away\n" })
          : harness.deps.exec(service, command, env),
    },
    "import",
    {
      file: "-",
      stdio: {
        stdin: Stream.sync(() => {
          opened = true;
          return new TextEncoder().encode("SELECT 1;");
        }),
      },
    },
  );
  expect(failureOf(exit)).toBeInstanceOf(SqlCommandFailedError);
  expect(failureOf(exit)).toMatchObject({ exitCode: 7, stderrTail: "server has gone away\n" });
  expect(opened).toBe(false);
});

test("a collation answer too long to be one stops the import", async () => {
  const harness = await setup("SELECT 1;", { serverAnswer: MARIADB_10_11.padEnd(512 * 1024 + 1, "x") });
  const error = failureOf(await run(harness.deps, "import"));
  expect(error).toBeInstanceOf(SqlCommandFailedError);
  expect(error).toMatchObject({ reason: "stdout-limit" });
  expect(harness.transfers()).toEqual([]);
});

test("a collation query that never answers times out", async () => {
  const harness = await setup("SELECT 1;");
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          executeDbCommand(
            {
              ...harness.deps,
              exec: (service, command, env) =>
                asking(command)
                  ? Stream.fromEffect(Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)))
                  : harness.deps.exec(service, command, env),
            },
            { action: "import", file: "dump.sql" },
          ),
        ),
      );
      yield* Deferred.await(asked);
      yield* TestClock.adjust("31 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(error).toMatchObject({ _tag: "SqlCommandFailedError", reason: "timeout" });
});

test("an answer Lando does not recognize leaves collations to the server", async () => {
  const dump = dumpWith("utf8mb4_ja_0900_as_cs");
  const harness = await setup(dump, { serverAnswer: MARIADB_10_11.slice(0, 200) });
  const exit = await run(harness.deps, "import");
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isSuccess(exit)) expect(exit.value).not.toHaveProperty("dumpAdjustments");
});

const REJECTED = "ERROR 1273 (HY000) at line 25: Unknown collation: 'utf8mb4_ja_0900_as_cs'\n";
const loadError = (fields: Partial<ConstructorParameters<typeof DataTransferError>[0]> = {}) =>
  new DataTransferError({
    message: "The service command failed.",
    operation: "exec",
    reason: "exit",
    exitCode: 1,
    stderrTail: REJECTED,
    remediation: "Fix the command.",
    ...fields,
  });

const REJECTED_MODE =
  "ERROR 1231 (42000) at line 1: Variable 'sql_mode' can't be set to the value of 'TIME_TRUNCATE_FRACTIONAL'\n";
/** With comments on, MariaDB's client prints the statement before its error. */
const echoed = (statement: string, error: string) =>
  `--------------\n${statement}\n--------------\n\n${error}`;

test.each([
  ["collation", "utf8mb4_ja_0900_as_cs", REJECTED, /services\.database\.type mysql:8\.4/u],
  [
    "collation",
    "utf8mb4_ja_0900_as_cs",
    echoed(dumpWith("utf8mb4_ja_0900_as_cs").trim(), REJECTED),
    /services\.database\.type mysql:8\.4/u,
  ],
  // The database has a close match, which Lando does not write into a routine's body.
  [
    "collation",
    "utf8mb4_0900_as_cs",
    REJECTED.replace("utf8mb4_ja_0900_as_cs", "utf8mb4_0900_as_cs"),
    /^(?!.*app:config:set).*Write utf8mb4_uca1400_nopad_as_cs instead of utf8mb4_0900_as_cs/u,
  ],
  // The database does not need this one, so another type is not the answer.
  ["sql-mode", "TIME_TRUNCATE_FRACTIONAL", REJECTED_MODE, /^(?!.*app:config:set).*TIME_TRUNCATE_FRACTIONAL/u],
  [
    "sql-mode",
    "EMPTY_STRING_IS_NULL",
    echoed(
      "SET sql_mode='EMPTY_STRING_IS_NULL'",
      REJECTED_MODE.replace("TIME_TRUNCATE_FRACTIONAL", "EMPTY_STRING_IS_NULL"),
    ),
    /./u,
  ],
] as const)(
  "a %s the server rejects during the load is named, with the way back (%s)",
  async (feature, name, stderrTail, advice) => {
    const harness = await setup("SELECT 1;");
    let loads = 0;
    const exit = await run(
      {
        ...harness.deps,
        prepareServiceTransfer: harness.prepareWithDelivery(() => {
          loads += 1;
          return Effect.fail(loadError({ stderrTail }));
        }),
      },
      "import",
    );
    const error = failureOf(exit);
    if (!(error instanceof SqlDumpIncompatibleError)) throw new Error("expected an incompatible dump");
    expect(error.remediation).toMatch(/lando db:restore snap-\S+ --service database/u);
    expect(error.remediation).toMatch(advice);
    expect(error).toMatchObject({
      feature,
      missing: name,
      reason: "server-rejected",
      exitCode: 1,
      stderrTail,
      recoverySnapshotId: expect.stringMatching(/^snap-/u),
    });
    expect(loads).toBe(1);
  },
);

test("db:seed names the collation to write instead, like db:import", async () => {
  const harness = await setup("SELECT 1;");
  const stderrTail = REJECTED.replace("utf8mb4_ja_0900_as_cs", "utf8mb4_0900_as_cs");
  const exit = await run(
    {
      ...harness.deps,
      prepareServiceTransfer: harness.prepareWithDelivery(() => Effect.fail(loadError({ stderrTail }))),
    },
    "seed",
  );
  expect(failureOf(exit)).toMatchObject({
    _tag: "SqlDumpIncompatibleError",
    remediation: expect.stringContaining("Write utf8mb4_uca1400_nopad_as_cs instead of utf8mb4_0900_as_cs"),
  });
});

test.each([
  ["ERROR 1153 (08S01) at line 38: Got a packet bigger than 'max_allowed_packet' bytes\n"],
  ["ERROR 2006 (HY000) at line 38: Server has gone away\n"],
  ["ERROR 2006 (HY000) at line 38: MySQL server has gone away\n"],
  ["ERROR 2013 (HY000) at line 38: Lost connection to MySQL server during query\n"],
])("names max_allowed_packet when the server drops a load: %j", async (stderrTail) => {
  const harness = await setup("SELECT 1;");
  const prepareServiceTransfer = harness.prepareWithDelivery(() => Effect.fail(loadError({ stderrTail })));
  for (const action of ["import", "seed"] as const) {
    const error = failureOf(await run({ ...harness.deps, prepareServiceTransfer }, action));
    if (!(error instanceof DataTransferError)) throw new Error("expected a transfer failure");
    expect(error).toMatchObject({ operation: "exec", reason: "exit", exitCode: 1, stderrTail });
    expect(error.message).toContain("max_allowed_packet");
    expect(error.remediation).toContain("lando app:config:set services.database.cnf.max_allowed_packet 1G");
    expect(error.remediation).toContain("lando logs -s database");
  }
});

test.each([
  ["another error", loadError({ stderrTail: "ERROR 1064 (42000) at line 1: Unknown collation: 'x'\n" })],
  [
    "text inside another message",
    loadError({ stderrTail: `ERROR 1062 (23000): Duplicate '${REJECTED.trim()}'\n` }),
  ],
  ["another variable", loadError({ stderrTail: REJECTED_MODE.replace("sql_mode", "time_zone") })],
  ["a value that is not one name", loadError({ stderrTail: REJECTED_MODE.replace("TIME_", "TIME ") })],
  [
    "a value that is no mode",
    loadError({ stderrTail: REJECTED_MODE.replace("TIME_TRUNCATE_FRACTIONAL", "NULL") }),
  ],
  ["a number", loadError({ stderrTail: REJECTED_MODE.replace("TIME_TRUNCATE_FRACTIONAL", "99999999999") })],
  ["a cut-off line", loadError({ stderrTail: "ERROR 1273 (HY000) at line 25: Unknown collation: 'utf8mb" })],
  ["an unknown exit code", loadError({ exitCode: undefined })],
  ["a successful exit", loadError({ exitCode: 0 })],
  ["an error before another line", loadError({ stderrTail: `${REJECTED}Lost connection\n` })],
  [
    "an error after another error",
    loadError({ stderrTail: `ERROR 1062 (23000) at line 3: Duplicate entry\n${REJECTED}` }),
  ],
  [
    "a name too long for an identifier",
    loadError({ stderrTail: REJECTED.replace("utf8mb4_ja", "x".repeat(60)) }),
  ],
  ["a lost connection", loadError({ reason: "provider" })],
  ["another step", loadError({ operation: "copyToService" })],
])("%s stays a transfer failure", async (_label, failure) => {
  const harness = await setup("SELECT 1;");
  const exit = await run(
    {
      ...harness.deps,
      prepareServiceTransfer: harness.prepareWithDelivery(() => Effect.fail(failure)),
    },
    "import",
  );
  const error = failureOf(exit);
  expect(error).toBeInstanceOf(DataTransferError);
  expect(error).toMatchObject({ remediation: expect.not.stringContaining("max_allowed_packet") });
});

test("a cleanup failure that names a collation stays a transfer failure", async () => {
  const harness = await setup("SELECT 1;");
  const cleanup = annotateFailureRole(Cause.fail(loadError()), "cleanup");
  const exit = await run(
    {
      ...harness.deps,
      prepareServiceTransfer: harness.prepareWithDelivery(() => Effect.failCause(cleanup)),
    },
    "import",
  );
  expect(failureOf(exit)).toBeInstanceOf(DataTransferError);
});
