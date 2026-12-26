import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { config } from "../../src/operations/config.ts";
import { GlobalConfigSources } from "../../src/services/config.ts";

test.each([false, true])(
  "rejects invalid router.defaultDomain before writing (dryRun=%s)",
  async (dryRun) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-config-domain-"));
    const file = join(root, "config.yml");
    const before = "defaultRenderer: json\nproxy:\n  defaultDomain: lando.test\n";
    try {
      await writeFile(file, before);
      // When
      const result = await Effect.runPromise(
        config({
          subcommand: "set",
          key: "router.defaultDomain",
          value: "x.test:80/a",
          configPath: file,
          dryRun,
        }).pipe(
          Effect.provideService(GlobalConfigSources, { env: {}, sources: { user: false, env: false } }),
          Effect.result,
        ),
      );
      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(LandofileWriteValidationError);
        if (result.failure instanceof LandofileWriteValidationError)
          expect(result.failure.issues.map(({ path }) => path)).toEqual([["router", "defaultDomain"]]);
      }
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
