import { afterEach, expect, test } from "bun:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";
import { MARIADB_NATIVE_HEADER, MYSQL_NATIVE_HEADER } from "./support/mysql-export.ts";

afterEach(cleanupSqlTestDeps);

const encode = (text: string) => new TextEncoder().encode(text);

test.each([
  ["mysql:8.4", MYSQL_NATIVE_HEADER, "\n"],
  ["mariadb:11.4", MARIADB_NATIVE_HEADER.replaceAll("\n", "\r\n"), "\r\n"],
] as const)("exports %s defaults and routines without changing native bytes", async (type, preamble, eol) => {
  const head = encode(preamble);
  const body = Uint8Array.from([
    ...encode("CREATE PROCEDURE find_person(IN p VARCHAR(20)) SELECT p;\n-- an opaque byte: "),
    0xff,
    ...encode("\n-- Dump completed on 2026-12-25 00:00:00\n"),
  ]);
  const parts: number[] = [];
  const harness = makeSqlTestDeps({ type, password: "app-password", rootPassword: "root-password" });
  const result = await Effect.runPromise(
    executeDbCommand(
      {
        ...harness.deps,
        exec(service, command, env) {
          const query = command[command.indexOf("-e") + 1];
          if (!query?.includes("@@session.character_set_database"))
            return harness.deps.exec(service, command, env);
          const selected =
            query.includes("@@session.collation_database") &&
            command.includes("-B") &&
            command.includes("-N") &&
            command.includes("-D") &&
            command[command.indexOf("-D") + 1] === "sql-app" &&
            command[command.indexOf("-u") + 1] === "lando" &&
            env?.MYSQL_PWD === "app-password";
          return sqlResult({
            exitCode: selected ? 0 : 1,
            stdout: `utf8mb4\tutf8mb4_unicode_ci${eol}`,
            stderr: "",
          });
        },
        read: (from) => {
          // The native tool emits routine bodies only when requested.
          const payload =
            from._tag === "serviceCmd" && from.command.includes("--routines")
              ? [...head, ...body]
              : [...head];
          return Stream.fromIterable(payload.map((byte) => Uint8Array.of(byte)));
        },
      },
      {
        action: "export",
        file: "-",
        stdio: {
          stdout: (chunk) =>
            Effect.sync(() => {
              parts.push(...chunk);
            }),
        },
      },
    ).pipe(Effect.scoped),
  );

  expect(Uint8Array.from(parts)).toEqual(
    Uint8Array.from([
      ...head,
      ...encode(`ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;${eol}`),
      ...body,
    ]),
  );
  expect(result.sizeBytes).toBe(parts.length);
});

test.each([
  ["no row", "", "protocol"],
  ["no terminator", "utf8mb4\tutf8mb4_unicode_ci", "protocol"],
  ["extra row", "utf8mb4\tutf8mb4_unicode_ci\nutf8mb4\tutf8mb4_bin\n", "protocol"],
  ["null collation", "utf8mb4\tNULL\n", "protocol"],
  ["extra field", "utf8mb4\tutf8mb4_bin\tunexpected_value\n", "protocol"],
  ["a leading BOM", "\uFEFFutf8mb4\tutf8mb4_bin\n", "protocol"],
  ["non-ASCII identifier", "utf8mb4\tutf8mb4_ſecret\n", "protocol"],
  ["SQL punctuation", "utf8mb4\tutf8mb4_bin; SELECT secret\n", "protocol"],
  ["oversized identifier", `utf8mb4\t${"x".repeat(65)}\n`, "protocol"],
  ["oversized answer", "oversized_secret".repeat(20), "stdout-limit"],
] as const)("does not publish a dump for database defaults with %s", async (_, stdout, reason) => {
  const harness = makeSqlTestDeps({ password: "app-password" });
  const file = join(harness.root, "existing.sql.gz");
  await writeFile(file, "previous dump");
  const files = (await readdir(harness.root)).sort();
  const failure = await Effect.runPromise(
    executeDbCommand(
      {
        ...harness.deps,
        exec(service, command, env) {
          return command.join(" ").includes("@@session.character_set_database")
            ? sqlResult({ exitCode: 0, stdout, stderr: "" })
            : harness.deps.exec(service, command, env);
        },
      },
      { action: "export", file },
    ).pipe(Effect.scoped, Effect.result),
  );

  expect(failure).toMatchObject({ failure: { _tag: "SqlCommandFailedError", reason } });
  if (stdout.length > 0) expect(JSON.stringify(failure)).not.toContain(JSON.stringify(stdout));
  expect(harness.reads()).toEqual([]);
  expect(await readFile(file, "utf8")).toBe("previous dump");
  expect((await readdir(harness.root)).sort()).toEqual(files);
});

test.each([
  ["empty", "", { _tag: "SqlDumpIncompleteError", reason: "empty" }],
  [
    "non-native",
    "-- unknown dump private-data\nSELECT 1;\n",
    { _tag: "SqlCommandFailedError", reason: "protocol" },
  ],
  [
    "missing header terminator",
    MYSQL_NATIVE_HEADER.trimEnd(),
    { _tag: "SqlCommandFailedError", reason: "protocol" },
  ],
  [
    "oversized",
    `${MYSQL_NATIVE_HEADER.slice(0, -1)}-- ${"x".repeat(4096)}\n\n`,
    { _tag: "SqlCommandFailedError", reason: "protocol" },
  ],
] as const)("does not publish bytes from an %s native preamble", async (_, preamble, error) => {
  const harness = makeSqlTestDeps({ password: "app-password", readPayload: encode(preamble) });
  const stdout: Uint8Array[] = [];
  const failure = await Effect.runPromise(
    executeDbCommand(harness.deps, {
      action: "export",
      file: "-",
      stdio: {
        stdout: (chunk) =>
          Effect.sync(() => {
            stdout.push(chunk);
          }),
      },
    }).pipe(Effect.scoped, Effect.result),
  );
  expect(failure).toMatchObject({ failure: error });
  expect(JSON.stringify(failure)).not.toContain("private-data");
  expect(stdout).toEqual([]);
});
