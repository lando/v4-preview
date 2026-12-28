import { afterEach, expect, test } from "bun:test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DataTransferError } from "@lando/sdk/errors";
import type { ExecChunk } from "@lando/sdk/services";
import { Effect, Result, Stream } from "effect";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";
import { MARIADB_NATIVE_HEADER, MYSQL_DUMP_BODY, MYSQL_NATIVE_HEADER } from "./support/mysql-export.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";
import { sourcePlan } from "./support/source-plan.ts";

afterEach(cleanupSqlTestDeps);

test("a failing source dump leaves the target untouched and a retry can seed it only once", async () => {
  let sourceExists = false;
  let dumps = 0;
  const loaded: string[] = [];
  const routine = "CREATE PROCEDURE p() SELECT 1;\n";
  const { deps, mover } = await makeRetentionTestDeps(
    { password: "target-secret", appliedPlans: Effect.succeed([sourcePlan("/shop")]) },
    {
      execStream: (target, spec) =>
        Stream.unwrap(
          Effect.promise(async (): Promise<Stream.Stream<ExecChunk>> => {
            if (target.app === "shop") {
              dumps += 1;
              const body = spec.command.includes("--routines")
                ? `CREATE DEFINER=admin@localhost PROCEDURE p() SELECT 1;\n${MYSQL_DUMP_BODY}`
                : MYSQL_DUMP_BODY;
              return sourceExists
                ? Stream.make(
                    { kind: "stdout" as const, chunk: new TextEncoder().encode(MYSQL_NATIVE_HEADER + body) },
                    { exitCode: 0 },
                  )
                : Stream.make(
                    {
                      kind: "stderr" as const,
                      chunk: new TextEncoder().encode("mysqldump: missing source-db (source-secret)"),
                    },
                    { exitCode: 2 },
                  );
            }
            if (spec.env?.MYSQL_PWD !== "target-secret" || spec.command.at(-1) !== "sql-app")
              throw new Error("The load must authenticate and select the target database");
            if (spec.stdinStream === undefined) throw new Error("Expected a staged database load");
            const decoder = new TextDecoder();
            let sql = "";
            for await (const chunk of spec.stdinStream) sql += decoder.decode(chunk, { stream: true });
            loaded.push(sql + decoder.decode());
            return Stream.make({ exitCode: 0 });
          }),
        ),
    },
  );
  const run = () =>
    Effect.runPromise(
      executeDbCommand(
        {
          ...deps,
          read: mover.read,
          prepareServiceTransfer: mover.prepareServiceTransfer,
        },
        { action: "seed", fromApp: "shop" },
      ).pipe(Effect.result),
    );

  const first = await run();
  if (!Result.isFailure(first) || !(first.failure instanceof DataTransferError))
    throw new Error("Expected the source client's transfer failure");
  expect(first.failure).toMatchObject({
    operation: "execStream",
    reason: "exit",
    exitCode: 2,
    stderrTail: expect.stringContaining("missing source-db"),
  });
  expect(first.failure.stderrTail).not.toContain("source-secret");
  expect(loaded).toEqual([]);
  sourceExists = true;
  expect(await run()).toMatchObject({ success: { seedStatus: "seeded" } });
  expect(await run()).toMatchObject({ failure: { _tag: "SqlSeedStateError", status: "seeded" } });
  expect(dumps).toBe(2);
  expect(loaded).toEqual([
    `${MYSQL_NATIVE_HEADER}ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n${routine}${MYSQL_DUMP_BODY}`,
  ]);
});

test("logical seed adjusts source defaults for the target and reports the loaded size", async () => {
  const source = sourcePlan("/shop", "mariadb:11.4");
  const harness = makeSqlTestDeps({
    password: "target-secret",
    type: "mariadb:10.11",
    observedVersion: "10.11.20-MariaDB",
    appliedPlans: Effect.succeed([source]),
  });
  let loaded = "";
  let warningsAtLoad: readonly unknown[] = [];
  const result = await Effect.runPromise(
    executeDbCommand(
      {
        ...harness.deps,
        execSource: () => () =>
          sqlResult({
            exitCode: 0,
            stdout: "utf8mb4\tutf8mb4_0900_ai_ci\n",
            stderr: "",
          }),
        prepareServiceTransfer: harness.prepareWithDelivery((spec) =>
          Effect.gen(function* () {
            if (spec.from._tag !== "hostPath") throw new Error("Expected a staged database load");
            const { path } = spec.from;
            loaded = yield* Effect.promise(() => readFile(path, "utf8"));
            warningsAtLoad = harness.events().filter((event) => event._tag === "message.warn");
            return yield* harness.deliver(spec);
          }),
        ),
      },
      { action: "seed", fromApp: source.id },
    ),
  );

  expect(loaded).toBe(
    `${MARIADB_NATIVE_HEADER.split("\n").slice(1).join("\n")}ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_nopad_ai_ci;\n${MYSQL_DUMP_BODY}`,
  );
  expect(warningsAtLoad).toMatchObject([{ code: "LANDO_DUMP_COLLATION_REPLACED" }]);
  expect(result).toMatchObject({
    seedStatus: "seeded",
    sizeBytes: Buffer.byteLength(loaded, "utf8"),
    dumpAdjustments: [
      { kind: "sandbox-line", count: 1 },
      {
        kind: "collation",
        from: "utf8mb4_0900_ai_ci",
        to: "utf8mb4_uca1400_nopad_ai_ci",
        count: 1,
        basis: "alias",
      },
    ],
  });
});

test.each([
  {
    label: "empty",
    badDump: "",
    error: { _tag: "SqlDumpIncompleteError", reason: "empty", path: "shop/database" },
  },
  {
    label: "truncated",
    badDump: `${MYSQL_NATIVE_HEADER}SELECT 1;\n`,
    error: { _tag: "SqlDumpIncompleteError", reason: "truncated", path: "shop/database" },
  },
  {
    label: "incompatible",
    badDump: `${MYSQL_NATIVE_HEADER}SET sql_mode='ORACLE';\n${MYSQL_DUMP_BODY}`,
    error: {
      _tag: "SqlDumpIncompatibleError",
      reason: "unsupported",
      feature: "sql-mode",
      missing: "ORACLE",
    },
  },
  {
    label: "truncated and incompatible",
    badDump: `${MYSQL_NATIVE_HEADER}SET sql_mode='ORACLE'`,
    error: {
      _tag: "SqlDumpIncompatibleError",
      reason: "unsupported",
      feature: "sql-mode",
      missing: "ORACLE",
    },
  },
])("a logical app dump that is $label fails before claim and can be retried", async ({ badDump, error }) => {
  const harness = makeSqlTestDeps({
    password: "target-secret",
    appliedPlans: Effect.succeed([sourcePlan("/shop")]),
  });
  if (error._tag === "SqlDumpIncompatibleError") {
    const file = join(harness.root, "source.sql");
    await writeFile(file, badDump);
    expect(
      await Effect.runPromise(executeDbCommand(harness.deps, { action: "seed", file }).pipe(Effect.result)),
    ).toMatchObject({ failure: error });
  }
  const seed = { action: "seed", fromApp: "shop" } as const;
  const result = await Effect.runPromise(
    executeDbCommand(
      { ...harness.deps, read: () => Stream.succeed(new TextEncoder().encode(badDump)) },
      seed,
    ).pipe(Effect.result),
  );
  expect(result).toMatchObject({ failure: error });
  expect(harness.lifecycle()).toEqual([]);
  expect(harness.transfers()).toEqual([]);
  expect(await Effect.runPromise(executeDbCommand(harness.deps, seed))).toMatchObject({
    seedStatus: "seeded",
  });
});

test("app seeding fails closed when the target has no initialization receipt", async () => {
  const harness = makeSqlTestDeps({
    password: "target-secret",
    appliedPlans: Effect.succeed([sourcePlan("/shop")]),
  });
  const { deps } = harness;
  const result = await Effect.runPromise(
    executeDbCommand(
      {
        ...deps,
        initialization: (identity) =>
          deps
            .initialization(identity)
            .pipe(Effect.map((state) => ({ ...state, read: Effect.succeed(null) }))),
      },
      { action: "seed", fromApp: "shop" },
    ).pipe(Effect.result),
  );

  expect(result).toMatchObject({ failure: { _tag: "SqlSeedStateError", status: "unknown" } });
  expect(harness.reads()).toHaveLength(1);
  expect(harness.lifecycle()).toEqual(["lock"]);
  expect(harness.transfers()).toEqual([]);
});

test("an unavailable staging directory does not start the source dump or consume the seed", async () => {
  const { deps, reads, lifecycle } = makeSqlTestDeps({
    password: "target-secret",
    appliedPlans: Effect.succeed([sourcePlan("/shop")]),
  });
  await writeFile(deps.stagingDir, "a file in the way");
  const seed = { action: "seed", fromApp: "shop" } as const;

  expect(await Effect.runPromise(executeDbCommand(deps, seed).pipe(Effect.result))).toMatchObject({
    failure: { _tag: "DataTransferError", operation: "stage" },
  });
  expect(lifecycle()).toEqual([]);
  expect(reads()).toEqual([]);
  await unlink(deps.stagingDir);
  expect(await Effect.runPromise(executeDbCommand(deps, seed))).toMatchObject({ seedStatus: "seeded" });
});
