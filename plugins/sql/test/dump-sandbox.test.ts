import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Stream } from "effect";

import { prepareImportDump } from "../src/dump-file.ts";
import { stripSandboxLine } from "../src/dump-sandbox.ts";
import { executeDbCommand } from "../src/execute.ts";
import { dumpCompleteness } from "../src/families.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";

const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const encode = (text: string) => new TextEncoder().encode(text);
const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const output = new Uint8Array(left.byteLength + right.byteLength);
  output.set(left);
  output.set(right, left.byteLength);
  return output;
};

// MariaDB 10.5.25, 10.6.18, 10.11.8, 11.0.6, 11.1.5, 11.2.4, and 11.4.2 write `/*!`; later releases `/*M!`.
const SANDBOX = "/*!999999\\- enable the sandbox mode */";
const SANDBOX_M = "/*M!999999\\- enable the sandbox mode */";
const MARIADB_BODY =
  "-- MariaDB dump 10.19-11.4.2-MariaDB\nCREATE TABLE t (id int);\n-- Dump completed on 2026-11-04 10:00:00\n";

const noPrivateAccess = { enforce: async () => undefined, verify: async () => undefined };

const applyStrip = async (chunks: ReadonlyArray<Uint8Array>): Promise<Uint8Array> => {
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }).pipeThrough(stripSandboxLine());
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

describe("sandbox line stripping", () => {
  describe("byte transform", () => {
    test.each([
      ["the /*! form as mariadb-dump writes it", `${SANDBOX} \n`],
      ["the /*M! form as mariadb-dump writes it", `${SANDBOX_M} \n`],
      ["a line without the trailing space", `${SANDBOX}\n`],
      ["a CRLF line", `${SANDBOX}\r\n`],
      ["a CRLF line with the trailing space", `${SANDBOX_M} \r\n`],
    ])("strips %s", async (_label, line) => {
      expect(await applyStrip([encode(`${line}${MARIADB_BODY}`)])).toEqual(encode(MARIADB_BODY));
    });

    test("strips the line from 1-byte chunks", async () => {
      const input = encode(`${SANDBOX_M} \r\n${MARIADB_BODY}`);
      expect(await applyStrip(Array.from(input, (byte) => Uint8Array.of(byte)))).toEqual(
        encode(MARIADB_BODY),
      );
    });

    test.each([17, SANDBOX.length, SANDBOX.length + 1, SANDBOX.length + 2])(
      "strips the line when a chunk ends after byte %i",
      async (split) => {
        const input = encode(`${SANDBOX} \r\n${MARIADB_BODY}`);
        expect(await applyStrip([input.subarray(0, split), input.subarray(split)])).toEqual(
          encode(MARIADB_BODY),
        );
      },
    );

    test.each([
      ["a dump without the line", MARIADB_BODY],
      ["the line after the first line", `-- header\n${SANDBOX} \n${MARIADB_BODY}`],
      ["a longer comment that shares the prefix", `${SANDBOX}; SELECT 1;\n${MARIADB_BODY}`],
      ["short input with no newline", "select 1;"],
      ["a partial line at the end of the input", SANDBOX.slice(0, 20)],
    ])("leaves %s unchanged", async (_label, text) => {
      expect(await applyStrip([encode(text)])).toEqual(encode(text));
    });

    test("passes latin1 bytes on line 1 through unchanged", async () => {
      const input = concatBytes(Uint8Array.of(0xc0, 0xe9, 0xf1, 0x0a), encode(MARIADB_BODY));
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

    const prepare = async (input: {
      readonly file: string;
      readonly stripSandboxLine: boolean;
      readonly stdin?: Stream.Stream<Uint8Array>;
    }) => {
      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          prepareImportDump({
            appRoot: root,
            stagingDir: join(root, "staging"),
            privateFileAccess: noPrivateAccess,
            completeness: dumpCompleteness("mysql"),
            stripSandboxLine: input.stripSandboxLine,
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

    test("stages an uncompressed file without its sandbox line and leaves the file unchanged", async () => {
      const path = join(root, "dump.sql");
      const original = `${SANDBOX} \n${MARIADB_BODY}`;
      await writeFile(path, original);
      const prepared = await prepare({ file: path, stripSandboxLine: true });
      expect(prepared.path.startsWith(join(root, "staging"))).toBe(true);
      expect(prepared.bytes).toEqual(encode(MARIADB_BODY));
      expect(prepared.digest).toBe(sha256(MARIADB_BODY));
      expect(await readFile(path, "utf8")).toBe(original);
    });

    test("reads an uncompressed file without the line in place", async () => {
      const path = join(root, "plain.sql");
      await writeFile(path, MARIADB_BODY);
      const prepared = await prepare({ file: path, stripSandboxLine: true });
      expect(prepared.path).toBe(path);
      expect(prepared.digest).toBe(sha256(MARIADB_BODY));
    });

    test("strips the line from gzip and zstd files", async () => {
      for (const [name, compress] of [
        ["dump.sql.gz", Bun.gzipSync],
        ["dump.sql.zst", Bun.zstdCompressSync],
      ] as const) {
        const path = join(root, name);
        const compressed = compress(encode(`${SANDBOX_M} \n${MARIADB_BODY}`));
        await writeFile(path, compressed);
        const prepared = await prepare({ file: path, stripSandboxLine: true });
        expect(prepared.bytes).toEqual(encode(MARIADB_BODY));
        expect(prepared.digest).toBe(sha256(MARIADB_BODY));
        expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array(compressed));
      }
    });

    test("strips the line from stdin split across 1-byte chunks", async () => {
      const input = encode(`${SANDBOX}\r\n${MARIADB_BODY}`);
      const prepared = await prepare({
        file: "-",
        stripSandboxLine: true,
        stdin: Stream.make(...Array.from(input, (byte) => Uint8Array.of(byte))),
      });
      expect(prepared.bytes).toEqual(encode(MARIADB_BODY));
    });

    test("keeps the line in place when the client reads it", async () => {
      const path = join(root, "dump.sql");
      const original = `${SANDBOX_M} \n${MARIADB_BODY}`;
      await writeFile(path, original);
      const prepared = await prepare({ file: path, stripSandboxLine: false });
      expect(prepared.path).toBe(path);
      expect(prepared.digest).toBe(sha256(original));
    });
  });

  describe("db:import", () => {
    afterEach(cleanupSqlTestDeps);

    const PROBE_FLAG = "--sandbox";

    /** Imports a `/*M!` dump and returns the bytes handed to the client and the commands run. */
    const importDump = async (input: {
      readonly type: string;
      readonly probe?: { readonly exitCode: number } | "provider-failure";
    }) => {
      const harness = makeSqlTestDeps({
        type: input.type,
        observedVersion: input.type.startsWith("mariadb") ? "11.4.2-MariaDB" : "8.4.3",
        password: "secret",
        countStdout: "0",
      });
      const original = `${SANDBOX_M} \n${MARIADB_BODY}`;
      await writeFile(join(harness.root, "dump.sql"), original);
      let imported: Uint8Array | undefined;
      const commands: Array<ReadonlyArray<string>> = [];
      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          executeDbCommand(
            {
              ...harness.deps,
              exec: (service, command, env) => {
                commands.push(command);
                if (!command.includes(PROBE_FLAG)) return harness.deps.exec(service, command, env);
                if (input.probe === "provider-failure")
                  return Stream.fail(
                    new ProviderUnavailableError({
                      providerId: "test",
                      operation: "exec",
                      message: "The runtime provider is unavailable.",
                      remediation: "Retry when the provider answers.",
                    }),
                  );
                return sqlResult({ exitCode: input.probe?.exitCode ?? 0, stdout: "", stderr: "" });
              },
              transfer: (spec) =>
                Effect.gen(function* () {
                  if (spec.from._tag === "hostPath") imported = new Uint8Array(readFileSync(spec.from.path));
                  return yield* harness.deps.transfer(spec);
                }),
            },
            { action: "import", yes: true, file: "dump.sql" },
          ),
        ),
      );
      return {
        exit,
        imported,
        probed: commands.some((command) => command.includes(PROBE_FLAG)),
        original,
      };
    };

    test("a mysql target gets the dump without the line and runs no probe", async () => {
      const result = await importDump({ type: "mysql:8.4" });
      if (!Exit.isSuccess(result.exit)) throw new Error(Cause.pretty(result.exit.cause));
      expect(result.imported).toEqual(encode(MARIADB_BODY));
      expect(result.probed).toBe(false);
    });

    test("a mariadb target whose client accepts --sandbox keeps the line", async () => {
      const result = await importDump({ type: "mariadb:11.4", probe: { exitCode: 0 } });
      if (!Exit.isSuccess(result.exit)) throw new Error(Cause.pretty(result.exit.cause));
      expect(result.imported).toEqual(encode(result.original));
    });

    test("a mariadb target whose client rejects --sandbox gets the dump without the line", async () => {
      const result = await importDump({ type: "mariadb", probe: { exitCode: 2 } });
      if (!Exit.isSuccess(result.exit)) throw new Error(Cause.pretty(result.exit.cause));
      expect(result.imported).toEqual(encode(MARIADB_BODY));
    });

    test("a probe that cannot run leaves the line out instead of failing the import", async () => {
      const result = await importDump({ type: "mariadb", probe: "provider-failure" });
      if (!Exit.isSuccess(result.exit)) throw new Error(Cause.pretty(result.exit.cause));
      expect(result.imported).toEqual(encode(MARIADB_BODY));
    });
  });
});
