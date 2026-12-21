import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataTransferSpec } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Stream } from "effect";

import { prepareImportDump } from "../src/dump-file.ts";
import { executeDbCommand } from "../src/execute.ts";
import { dumpAdjuster, dumpCompleteness } from "../src/families.ts";
import type { DumpAdjustment } from "../src/schemas.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const encode = (text: string) => new TextEncoder().encode(text);

const SANDBOX = "/*M!999999\\- enable the sandbox mode */ \n";
const HEADER = "-- MariaDB dump 10.19-11.4.2-MariaDB\n";
const TRAILER = "-- Dump completed on 2026-11-04 10:00:00\n";
const VIEW_AS_WRITTEN = [
  "/*!50001 CREATE ALGORITHM=UNDEFINED */",
  "/*!50013 DEFINER=`produser`@`%` SQL SECURITY DEFINER */",
  "/*!50001 VIEW `v` AS select `t`.`id` AS `id` from `t` */;",
  "",
].join("\n");
const VIEW_ADJUSTED = [
  "/*!50001 CREATE ALGORITHM=UNDEFINED */",
  "/*!50013 SQL SECURITY DEFINER */",
  "/*!50001 VIEW `v` AS select `t`.`id` AS `id` from `t` */;",
  "",
].join("\n");
const TABLE = "CREATE TABLE t (id int);\nINSERT INTO t VALUES (1);\n";

/** A dump with the sandbox line, a replication statement, and a view owned by another account. */
const AS_WRITTEN = `${SANDBOX}${HEADER}SET @@SESSION.SQL_LOG_BIN= 0;\n${TABLE}${VIEW_AS_WRITTEN}${TRAILER}`;
const ADJUSTED = `${HEADER}${TABLE}${VIEW_ADJUSTED}${TRAILER}`;
const ADJUSTMENTS: ReadonlyArray<DumpAdjustment> = [
  { kind: "sandbox-line", count: 1 },
  { kind: "definer", count: 1 },
  { kind: "replication", count: 1 },
];
const PLAIN = `${HEADER}${TABLE}${TRAILER}`;

const noPrivateAccess = { enforce: async () => undefined, verify: async () => undefined };

describe("prepareImportDump with a family adjuster", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lando-sql-adjust-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const prepare = async (input: {
    readonly file: string;
    readonly family?: "mysql" | "postgres";
    readonly stdin?: Stream.Stream<Uint8Array>;
  }) => {
    const family = input.family ?? "mysql";
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        prepareImportDump({
          appRoot: root,
          stagingDir: join(root, "staging"),
          privateFileAccess: noPrivateAccess,
          completeness: dumpCompleteness(family),
          adjuster: dumpAdjuster(family),
          file: input.file,
          ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        }).pipe(
          Effect.flatMap((prepared) =>
            Effect.promise(async () => ({
              ...prepared,
              bytes: Uint8Array.from(await readFile(prepared.path)),
            })),
          ),
        ),
      ),
    );
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    return exit.value;
  };

  test("stages an adjusted copy of an uncompressed file and leaves the file unchanged", async () => {
    const path = join(root, "dump.sql");
    await writeFile(path, AS_WRITTEN);
    const prepared = await prepare({ file: path });
    expect(prepared.path.startsWith(join(root, "staging"))).toBe(true);
    expect(prepared.bytes).toEqual(encode(ADJUSTED));
    expect(prepared.digest).toBe(sha256(ADJUSTED));
    expect(prepared.adjustments).toEqual(ADJUSTMENTS);
    expect(await readFile(path, "utf8")).toBe(AS_WRITTEN);
  });

  test("reads an uncompressed file that needs nothing in place", async () => {
    const path = join(root, "plain.sql");
    await writeFile(path, PLAIN);
    const prepared = await prepare({ file: path });
    expect(prepared.path).toBe(path);
    expect(prepared.digest).toBe(sha256(PLAIN));
    expect(prepared.adjustments).toEqual([]);
  });

  test("stages a file whose only adjustment is its unterminated last statement", async () => {
    const path = join(root, "tail.sql");
    await writeFile(path, `${TABLE}SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;`);
    const prepared = await prepare({ file: path });
    expect(prepared.path).not.toBe(path);
    expect(prepared.bytes).toEqual(encode(TABLE));
    expect(prepared.adjustments).toEqual([{ kind: "replication", count: 1 }]);
  });

  test("adjusts gzip and zstd files", async () => {
    for (const [name, compress] of [
      ["dump.sql.gz", Bun.gzipSync],
      ["dump.sql.zst", Bun.zstdCompressSync],
    ] as const) {
      const path = join(root, name);
      const compressed = compress(encode(AS_WRITTEN));
      await writeFile(path, compressed);
      const prepared = await prepare({ file: path });
      expect(prepared.bytes).toEqual(encode(ADJUSTED));
      expect(prepared.digest).toBe(sha256(ADJUSTED));
      expect(prepared.adjustments).toEqual(ADJUSTMENTS);
      expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array(compressed));
    }
  });

  test("adjusts stdin split across 1-byte chunks", async () => {
    const prepared = await prepare({
      file: "-",
      stdin: Stream.make(...Array.from(encode(AS_WRITTEN), (byte) => Uint8Array.of(byte))),
    });
    expect(prepared.bytes).toEqual(encode(ADJUSTED));
    expect(prepared.adjustments).toEqual(ADJUSTMENTS);
  });

  test("a family without an adjuster reads the file as written", async () => {
    const path = join(root, "dump.sql");
    await writeFile(path, AS_WRITTEN);
    const prepared = await prepare({ file: path, family: "postgres" });
    expect(prepared.path).toBe(path);
    expect(prepared.digest).toBe(sha256(AS_WRITTEN));
    expect(prepared.adjustments).toEqual([]);
  });
});

describe("db:import and db:seed of a dump from another server", () => {
  afterEach(cleanupSqlTestDeps);

  const runWith = async (input: {
    readonly type: string;
    readonly action: "import" | "seed";
    readonly dump: string;
  }) => {
    const harness = makeSqlTestDeps({
      type: input.type,
      observedVersion: input.type.startsWith("mariadb") ? "11.4.2-MariaDB" : "8.4.3",
      password: "secret",
      countStdout: "0",
    });
    await writeFile(join(harness.root, "dump.sql"), input.dump);
    let imported: Uint8Array | undefined;
    let load: DataTransferSpec["to"] | undefined;
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        executeDbCommand(
          {
            ...harness.deps,
            transfer: (spec) =>
              Effect.gen(function* () {
                if (spec.from._tag === "hostPath") imported = new Uint8Array(readFileSync(spec.from.path));
                load = spec.to;
                return yield* harness.deps.transfer(spec);
              }),
          },
          { action: input.action, yes: true, file: "dump.sql" },
        ),
      ),
    );
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    if (load?._tag !== "serviceCmd") throw new Error("expected the dump to load through the client");
    return { result: exit.value, imported, command: load.command, execs: harness.execs() };
  };

  test.each([
    ["mysql:8.4", ["--loose-system-command=OFF", "--loose-commands=OFF"]],
    ["mariadb:11.4", ["--loose-sandbox"]],
  ] as const)("a %s client gets the adjusted dump with client commands refused", async (type, flags) => {
    const { result, imported, command, execs } = await runWith({ type, action: "import", dump: AS_WRITTEN });
    expect(imported).toEqual(encode(ADJUSTED));
    expect(result).toMatchObject({ dumpAdjustments: ADJUSTMENTS });
    const separator = command.indexOf("--");
    for (const flag of flags) {
      expect(command.indexOf(flag)).toBeGreaterThan(-1);
      expect(command.indexOf(flag)).toBeLessThan(separator);
    }
    // No capability probe runs before the import.
    expect(execs.some((exec) => exec.command.some((part) => part.includes("sandbox")))).toBe(false);
  });

  test("an import that needs nothing reports no adjustments", async () => {
    const { result, imported } = await runWith({ type: "mysql:8.4", action: "import", dump: PLAIN });
    expect(imported).toEqual(encode(PLAIN));
    expect(result).not.toHaveProperty("dumpAdjustments");
  });

  test("db:seed from a file reports what it adjusted", async () => {
    const { result, imported } = await runWith({ type: "mariadb:11.4", action: "seed", dump: AS_WRITTEN });
    expect(result).toMatchObject({ seedStatus: "seeded" });
    expect(imported).toEqual(encode(ADJUSTED));
    expect(result).toMatchObject({ dumpAdjustments: ADJUSTMENTS });
  });
});
