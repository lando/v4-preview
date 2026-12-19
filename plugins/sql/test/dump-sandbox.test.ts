import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Stream } from "effect";

import { prepareImportDump } from "../src/dump-file.ts";
import { MARIADB_SANDBOX_PREFIX_BYTES, stripMariadbSandboxDirectiveTransform } from "../src/dump-sandbox.ts";
import { dumpCompleteness, stripsMariadbSandboxDirective } from "../src/families.ts";

const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const encode = (text: string) => new TextEncoder().encode(text);
const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const output = new Uint8Array(left.byteLength + right.byteLength);
  output.set(left);
  output.set(right, left.byteLength);
  return output;
};

const SANDBOX_LF = "/*!999999\\- enable the sandbox mode */\n";
const SANDBOX_CRLF = "/*!999999\\- enable the sandbox mode */\r\n";
const SANDBOX_SPACE_LF = "/*!999999\\- enable the sandbox mode */ \n";
const SANDBOX_SPACE_CRLF = "/*!999999\\- enable the sandbox mode */ \r\n";
const SANDBOX_MARIADB_COMPAT = "/*M!999999\\- enable the sandbox mode */ \n";
const MYSQL_BODY =
  "-- MySQL dump 10.13  Distrib 8.4.3\n--\nCREATE TABLE t (id int);\n-- Dump completed on 2026-11-04 10:00:00\n";
const MARIADB_BODY =
  "-- MariaDB dump 10.19-11.4.5-MariaDB\nCREATE TABLE t (id int);\n-- Dump completed on 2026-11-04 10:00:00\n";

const noPrivateAccess = { enforce: async () => undefined, verify: async () => undefined };

const applyStrip = async (chunks: ReadonlyArray<Uint8Array>): Promise<Uint8Array> => {
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }).pipeThrough(stripMariadbSandboxDirectiveTransform());
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

describe("MariaDB sandbox directive stripping", () => {
  test("the space-plus-CRLF form is 41 bytes", () => {
    expect(encode(SANDBOX_SPACE_CRLF).byteLength).toBe(MARIADB_SANDBOX_PREFIX_BYTES);
    expect(encode(SANDBOX_SPACE_LF).byteLength).toBe(MARIADB_SANDBOX_PREFIX_BYTES - 1);
    expect(encode(SANDBOX_CRLF).byteLength).toBe(MARIADB_SANDBOX_PREFIX_BYTES - 1);
    expect(encode(SANDBOX_LF).byteLength).toBe(MARIADB_SANDBOX_PREFIX_BYTES - 2);
  });

  describe("byte transform", () => {
    test("strips the LF directive from a single chunk", async () => {
      const input = encode(`${SANDBOX_LF}${MYSQL_BODY}`);
      expect(await applyStrip([input])).toEqual(encode(MYSQL_BODY));
    });

    test("strips the CRLF directive from a single chunk", async () => {
      const input = encode(`${SANDBOX_CRLF}${MYSQL_BODY}`);
      expect(await applyStrip([input])).toEqual(encode(MYSQL_BODY));
    });

    test("strips the mariadb-dump space-before-newline form", async () => {
      const input = encode(`${SANDBOX_SPACE_LF}${MYSQL_BODY}`);
      expect(await applyStrip([input])).toEqual(encode(MYSQL_BODY));
    });

    test("strips the space-plus-CRLF form", async () => {
      const input = encode(`${SANDBOX_SPACE_CRLF}${MYSQL_BODY}`);
      expect(await applyStrip([input])).toEqual(encode(MYSQL_BODY));
    });

    test("does not strip MariaDB's /*M! compatibility comment", async () => {
      const input = encode(`${SANDBOX_MARIADB_COMPAT}${MYSQL_BODY}`);
      expect(await applyStrip([input])).toEqual(input);
    });

    test("passes through a dump that does not start with the directive", async () => {
      const input = encode(MYSQL_BODY);
      expect(await applyStrip([input])).toEqual(input);
    });

    test("handles 1-byte chunks across the directive", async () => {
      const input = encode(`${SANDBOX_LF}${MYSQL_BODY}`);
      const chunks = Array.from(input, (byte) => Uint8Array.of(byte));
      expect(await applyStrip(chunks)).toEqual(encode(MYSQL_BODY));
    });

    test("handles a split in the middle of the directive", async () => {
      const input = encode(`${SANDBOX_LF}${MYSQL_BODY}`);
      expect(await applyStrip([input.subarray(0, 17), input.subarray(17)])).toEqual(encode(MYSQL_BODY));
    });

    test("handles a split between CR and LF", async () => {
      const input = encode(`${SANDBOX_CRLF}${MYSQL_BODY}`);
      const cr = encode(SANDBOX_CRLF).byteLength - 1;
      expect(await applyStrip([input.subarray(0, cr), input.subarray(cr)])).toEqual(encode(MYSQL_BODY));
    });

    test("handles a split between the trailing space and LF", async () => {
      const input = encode(`${SANDBOX_SPACE_LF}${MYSQL_BODY}`);
      const space = encode(SANDBOX_SPACE_LF).byteLength - 1;
      expect(await applyStrip([input.subarray(0, space), input.subarray(space)])).toEqual(encode(MYSQL_BODY));
    });

    test("flushes a short non-matching input with no newline", async () => {
      const input = encode("select 1;");
      expect(input.byteLength).toBeLessThan(MARIADB_SANDBOX_PREFIX_BYTES);
      expect(input.includes(0x0a)).toBe(false);
      expect(await applyStrip([input])).toEqual(input);
    });

    test("flushes a short directive prefix with no newline instead of dropping it", async () => {
      const input = encode(SANDBOX_LF.slice(0, 20));
      expect(input.byteLength).toBeLessThan(MARIADB_SANDBOX_PREFIX_BYTES);
      expect(await applyStrip([input])).toEqual(input);
    });

    test("passes latin1 bytes on line 1 through without corruption", async () => {
      const latin1Line = Uint8Array.of(0xc0, 0xe9, 0xf1, 0x0a);
      const input = concatBytes(latin1Line, encode(MYSQL_BODY));
      expect(await applyStrip([input])).toEqual(input);
    });
  });

  describe("prepareImportDump", () => {
    let root = "";
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "lando-sql-sandbox-"));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const prepare = (
      input: Omit<Parameters<typeof prepareImportDump>[0], "stagingDir" | "privateFileAccess" | "appRoot"> & {
        readonly family: "mysql" | "mariadb";
      },
    ) =>
      Effect.runPromiseExit(
        Effect.scoped(
          prepareImportDump({
            appRoot: root,
            stagingDir: join(root, "staging"),
            privateFileAccess: noPrivateAccess,
            completeness: dumpCompleteness(input.family),
            stripMariadbSandboxDirective: stripsMariadbSandboxDirective(input.family),
            file: input.file,
            ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
          }).pipe(
            Effect.flatMap((prepared) =>
              Effect.promise(async () => ({
                ...prepared,
                bytes: new Uint8Array(await readFile(prepared.path)),
              })),
            ),
          ),
        ),
      );

    test("strips the mariadb-dump space-before-newline line from an uncompressed mysql import", async () => {
      const path = join(root, "dump.sql");
      const original = `${SANDBOX_SPACE_LF}${MYSQL_BODY}`;
      await writeFile(path, original);
      const exit = await prepare({ file: path, family: "mysql" });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.path).not.toBe(path);
      expect(exit.value.bytes).toEqual(encode(MYSQL_BODY));
      expect(await readFile(path, "utf8")).toBe(original);
    });

    test("strips line 1 from an uncompressed mysql import without modifying the source file", async () => {
      const path = join(root, "dump.sql");
      const original = `${SANDBOX_LF}${MYSQL_BODY}`;
      await writeFile(path, original);
      const exit = await prepare({ file: path, family: "mysql" });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.path).not.toBe(path);
      expect(exit.value.path.startsWith(join(root, "staging"))).toBe(true);
      expect(exit.value.bytes).toEqual(encode(MYSQL_BODY));
      expect(exit.value.digest).toBe(sha256(MYSQL_BODY));
      expect(await readFile(path, "utf8")).toBe(original);
    });

    test("keeps the uncompressed mysql fast path when the directive is absent", async () => {
      const path = join(root, "plain.sql");
      await writeFile(path, MYSQL_BODY);
      const exit = await prepare({ file: path, family: "mysql" });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.path).toBe(path);
      expect(exit.value.bytes).toEqual(encode(MYSQL_BODY));
      expect(exit.value.digest).toBe(sha256(MYSQL_BODY));
    });

    test("strips the directive from mysql stdin", async () => {
      const exit = await prepare({
        file: "-",
        family: "mysql",
        stdin: Stream.make(encode(`${SANDBOX_LF}${MYSQL_BODY}`)),
      });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.bytes).toEqual(encode(MYSQL_BODY));
      expect(exit.value.digest).toBe(sha256(MYSQL_BODY));
    });

    test("strips the directive from a gzip mysql import", async () => {
      const path = join(root, "dump.sql.gz");
      const original = `${SANDBOX_LF}${MYSQL_BODY}`;
      const compressed = Bun.gzipSync(original);
      await writeFile(path, compressed);
      const exit = await prepare({ file: path, family: "mysql" });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.path).not.toBe(path);
      expect(exit.value.bytes).toEqual(encode(MYSQL_BODY));
      expect(exit.value.digest).toBe(sha256(MYSQL_BODY));
      expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array(compressed));
    });

    test("strips the directive from mysql stdin split across 1-byte chunks", async () => {
      const input = encode(`${SANDBOX_CRLF}${MYSQL_BODY}`);
      const exit = await prepare({
        file: "-",
        family: "mysql",
        stdin: Stream.make(...Array.from(input, (byte) => Uint8Array.of(byte))),
      });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.bytes).toEqual(encode(MYSQL_BODY));
    });

    test("leaves a mariadb target dump untouched, including the sandbox line", async () => {
      const path = join(root, "mariadb.sql");
      const original = `${SANDBOX_LF}${MARIADB_BODY}`;
      await writeFile(path, original);
      const exit = await prepare({ file: path, family: "mariadb" });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.path).toBe(path);
      expect(exit.value.bytes).toEqual(encode(original));
      expect(exit.value.digest).toBe(sha256(original));
    });

    test("flushes short non-matching mysql stdin with no newline", async () => {
      const input = encode("select 1;");
      const exit = await prepare({
        file: "-",
        family: "mysql",
        stdin: Stream.make(input),
      });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.bytes).toEqual(input);
    });

    test("passes latin1 bytes on line 1 through a mysql import without corruption", async () => {
      const latin1Line = Uint8Array.of(0xc0, 0xe9, 0xf1, 0x0a);
      const input = concatBytes(latin1Line, encode(MYSQL_BODY));
      const path = join(root, "latin1.sql");
      await writeFile(path, input);
      const exit = await prepare({ file: path, family: "mysql" });
      if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.path).toBe(path);
      expect(exit.value.bytes).toEqual(input);
    });
  });
});
