import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { publishFile } from "./support/publish-file.ts";

describe("export artifact metadata", () => {
  for (const compression of ["none", "gzip", "zstd"] as const) {
    test(`reports the written ${compression} artifact size and digest`, async () => {
      // Given
      const root = await mkdtemp(join(tmpdir(), "lando-export-result-"));
      const file = join(root, "dump");
      const payload = "select 1;\n".repeat(1000);
      try {
        // When
        const result = await Effect.runPromise(
          publishFile(file, Stream.make(new TextEncoder().encode(payload)), compression),
        );

        // Then
        expect(result.sizeBytes).toBe((await stat(file)).size);
        expect(result.digest).toBe(new Bun.CryptoHasher("sha256").update(await readFile(file)).digest("hex"));
        expect(result.accelerated).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
