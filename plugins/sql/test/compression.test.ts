import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqlDumpCompressionError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option, Stream } from "effect";

import {
  collectDumpPrefix,
  compressionFromExportPath,
  detectDumpCompression,
  transformDumpStream,
} from "../src/compression.ts";
import { publishFile } from "./support/publish-file.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("dump compression helpers", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lando-sql-compression-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("detectDumpCompression prefers gzip and zstd magic over an empty prefix", () => {
    expect(detectDumpCompression(new Uint8Array())).toBe("none");
    expect(detectDumpCompression(Uint8Array.from([0x1f]))).toBe("none");
    expect(detectDumpCompression(Uint8Array.from([0x1f, 0x8b]))).toBe("gzip");
    expect(detectDumpCompression(Uint8Array.from([0x28, 0xb5, 0x2f]))).toBe("none");
    expect(detectDumpCompression(Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd]))).toBe("zstd");
  });

  test("collectDumpPrefix waits for four bytes so split magic still detects", () => {
    const first = collectDumpPrefix(Uint8Array.from([0x28]), new Uint8Array());
    const second = collectDumpPrefix(Uint8Array.from([0xb5, 0x2f, 0xfd, 0x00]), first);
    expect(detectDumpCompression(first)).toBe("none");
    expect(detectDumpCompression(second)).toBe("zstd");
  });

  test("export suffix stays gzip for the default dump name", () => {
    expect(compressionFromExportPath("database.sql.gz")).toBe("gzip");
  });

  test.each([
    ["gzip", Bun.gunzipSync, [0x1f, 0x8b]],
    ["zstd", Bun.zstdDecompressSync, [0x28, 0xb5, 0x2f, 0xfd]],
  ] as const)("a %s export decompresses to the dump", async (compression, decompress, magic) => {
    const file = join(dir, "dump");

    await Effect.runPromise(publishFile(file, Stream.make(bytes("select 1;\n")), compression));

    const written = await readFile(file);
    expect(new TextDecoder().decode(decompress(written))).toBe("select 1;\n");
    expect([...written.subarray(0, magic.length)]).toEqual([...magic]);
  });

  test("fails with SqlDumpCompressionError when zstd magic is a lie", async () => {
    const lie = Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]);

    const exit = await Effect.runPromiseExit(
      Stream.runDrain(
        transformDumpStream(Stream.make(lie), {
          path: "lie.sql.zst",
          compression: "zstd",
          operation: "decompress",
        }),
      ),
    );

    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlDumpCompressionError);
    expect(error).toMatchObject({ compression: "zstd", operation: "decompress" });
  });

  const compressionLevels = [
    ["gzip", 9],
    ["zstd", 19],
  ] as const;

  test.each(compressionLevels)(
    "honors %s levels while preserving round-trip bytes",
    async (compression, highLevel) => {
      // Given
      const payload = Array.from(
        { length: 4000 },
        (_, id) => `INSERT INTO items VALUES (${id}, 'category-${id % 17}', 'value-${id % 113}');\n`,
      ).join("");

      // When
      const results = await Promise.all(
        [1, highLevel].map(async (level) => {
          const destination = join(dir, `level-${level}`);
          const result = await Effect.runPromise(
            publishFile(destination, Stream.make(bytes(payload)), compression, level),
          );
          return { level, destination, ...result };
        }),
      );

      // Then: match the native level explicitly, not just two potentially identical defaults.
      for (const result of results) {
        const expected = await new Response(
          new Blob([payload])
            .stream()
            .pipeThrough(new CompressionStream(compression, { level: result.level })),
        ).bytes();
        expect(new Uint8Array(await readFile(result.destination))).toEqual(new Uint8Array(expected));
        expect(
          await new Response(
            Bun.file(result.destination).stream().pipeThrough(new DecompressionStream(compression)),
          ).text(),
        ).toBe(payload);
      }
      expect(results[1]?.sizeBytes).toBeLessThanOrEqual(results[0]?.sizeBytes ?? 0);
      expect(results[1]?.digest).not.toBe(results[0]?.digest);
    },
  );

  test.each(compressionLevels)(
    "keeps native %s default bytes when the level is omitted",
    async (compression) => {
      // Given
      const payload = "SELECT 1;\n".repeat(1000);
      const destination = join(dir, "default.compressed");
      const expected = await new Response(
        new Blob([payload]).stream().pipeThrough(new CompressionStream(compression)),
      ).bytes();

      // When
      await Effect.runPromise(publishFile(destination, Stream.make(bytes(payload)), compression));

      // Then
      expect(new Uint8Array(await readFile(destination))).toEqual(new Uint8Array(expected));
    },
  );
});
