import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqlDumpCompressionError } from "@lando/sdk/errors";
import { Effect, Stream } from "effect";

import { publishFile } from "./support/publish-file.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("host dump compression safety", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lando-dump-safety-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test.each(["gzip", "zstd"] as const)("a %s export keeps no plaintext beside the dump", async (codec) => {
    // Random hexadecimal compresses little, so the codec writes before the source ends.
    const rows = Array.from({ length: 64 }, () =>
      bytes(`marker ${Buffer.from(crypto.getRandomValues(new Uint8Array(32_768))).toString("hex")}\n`),
    );
    const beside = new Set<string>();
    let largest = 0;
    const source = Stream.fromIterable(rows).pipe(
      Stream.tap(() =>
        Effect.promise(async () => {
          for (const name of await readdir(root)) {
            beside.add(name);
            const content = await readFile(join(root, name));
            largest = Math.max(largest, content.length);
            expect(content.includes("marker ")).toBe(false);
          }
        }),
      ),
    );

    await Effect.runPromise(publishFile(join(root, "dump.sql.gz"), source, codec));

    expect(largest).toBeGreaterThan(0);
    expect([...beside]).toEqual([expect.stringContaining("dump.sql.gz.tmp-")]);
    expect(await readdir(root)).toEqual(["dump.sql.gz"]);
  });

  test.each(["gzip", "zstd"] as const)(
    "a failing %s codec keeps its identity and the existing dump",
    async (compression) => {
      const destination = join(root, "existing");
      await writeFile(destination, "previous dump");
      const codec = globalThis.CompressionStream;
      globalThis.CompressionStream = class extends codec {
        constructor(...args: ConstructorParameters<typeof codec>) {
          super(...args);
          throw Object.assign(new Error("native codec failed"), { code: "ENOSPC" });
        }
      };
      try {
        const error = await Effect.runPromise(
          publishFile(destination, Stream.make(bytes("select 1;")), compression).pipe(Effect.flip),
        );
        expect(error).toBeInstanceOf(SqlDumpCompressionError);
        expect(error).toMatchObject({ compression, operation: "compress", path: destination });
      } finally {
        globalThis.CompressionStream = codec;
      }
      expect(await readFile(destination, "utf8")).toBe("previous dump");
      expect(await readdir(root)).toEqual(["existing"]);
    },
  );
});
