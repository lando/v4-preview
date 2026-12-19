import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqlDumpCompressionError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option } from "effect";

import {
  collectDumpPrefix,
  compressionFromExportPath,
  detectDumpCompression,
  writeDumpTransform,
} from "../src/compression.ts";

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

  test("collectDumpPrefix can peek 40 bytes without keeping the rest of a large chunk", () => {
    const chunk = Uint8Array.from({ length: 80 }, (_, index) => index);
    const prefix = collectDumpPrefix(chunk, new Uint8Array(), 40);
    expect(prefix.byteLength).toBe(40);
    expect(prefix).toEqual(chunk.subarray(0, 40));
    const next = collectDumpPrefix(Uint8Array.from([0xff]), prefix, 40);
    expect(next).toBe(prefix);
  });

  test("export suffix stays gzip for the default dump name", () => {
    expect(compressionFromExportPath("database.sql.gz")).toBe("gzip");
  });

  test("round-trips gzip through host CompressionStream", async () => {
    const source = join(dir, "plain.sql");
    const compressed = join(dir, "plain.sql.gz");
    const restored = join(dir, "restored.sql");
    await writeFile(source, "select 1;\n");

    await Effect.runPromise(writeDumpTransform(source, compressed, "gzip", "compress"));
    await Effect.runPromise(writeDumpTransform(compressed, restored, "gzip", "decompress"));

    expect(await readFile(restored, "utf8")).toBe("select 1;\n");
    expect(new Uint8Array(await readFile(compressed)).subarray(0, 2)).toEqual(Uint8Array.from([0x1f, 0x8b]));
  });

  test("round-trips zstd through host CompressionStream", async () => {
    const source = join(dir, "plain.sql");
    const compressed = join(dir, "plain.sql.zst");
    const restored = join(dir, "restored.sql");
    await writeFile(source, "select 2;\n");

    await Effect.runPromise(writeDumpTransform(source, compressed, "zstd", "compress"));
    await Effect.runPromise(writeDumpTransform(compressed, restored, "zstd", "decompress"));

    expect(await readFile(restored, "utf8")).toBe("select 2;\n");
    expect(new Uint8Array(await readFile(compressed)).subarray(0, 4)).toEqual(
      Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd]),
    );
  });

  test("fails with SqlDumpCompressionError when zstd magic is a lie", async () => {
    const path = join(dir, "lie.sql.zst");
    await writeFile(path, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));

    const exit = await Effect.runPromiseExit(
      writeDumpTransform(path, join(dir, "out.sql"), "zstd", "decompress"),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlDumpCompressionError);
    if (!(error instanceof SqlDumpCompressionError)) return;
    expect(error.compression).toBe("zstd");
    expect(error.operation).toBe("decompress");
  });

  const compressionLevels = [
    ["gzip", 9],
    ["zstd", 19],
  ] as const;

  test.each(compressionLevels)(
    "honors %s levels while preserving round-trip bytes",
    async (compression, highLevel) => {
      // Given
      const source = join(dir, "levels.sql");
      const payload = Array.from(
        { length: 4000 },
        (_, id) => `INSERT INTO items VALUES (${id}, 'category-${id % 17}', 'value-${id % 113}');\n`,
      ).join("");
      await writeFile(source, payload);

      // When
      const results = await Promise.all(
        [1, highLevel].map(async (level) => {
          const destination = join(dir, `level-${level}`);
          const result = await Effect.runPromise(
            writeDumpTransform(source, destination, compression, "compress", level),
          );
          return { level, destination, ...result };
        }),
      );

      // Then: match the native level explicitly, not just two potentially identical defaults.
      for (const result of results) {
        const expected = await new Response(
          Bun.file(source)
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
      const source = join(dir, "default.sql");
      const destination = join(dir, "default.compressed");
      await writeFile(source, "SELECT 1;\n".repeat(1000));
      const expected = await new Response(
        Bun.file(source).stream().pipeThrough(new CompressionStream(compression)),
      ).bytes();

      // When
      await Effect.runPromise(writeDumpTransform(source, destination, compression, "compress"));

      // Then
      expect(new Uint8Array(await readFile(destination))).toEqual(new Uint8Array(expected));
    },
  );
});
