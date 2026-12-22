import { afterEach, describe, expect, test } from "bun:test";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option } from "effect";

import { dbInputFromCommand, validateExportCompression } from "../src/command-input.ts";
import { spec as exportSpec } from "../src/commands/export.ts";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

describe("export compression level input", () => {
  test.each(["1.5", "NaN", "Infinity", "9007199254740992"])("rejects non-integer %s at parse time", (raw) => {
    // Given / When / Then
    expect(() => exportSpec.flags["compression-level"].parse(raw)).toThrow(RangeError);
  });

  test.each([
    ["dump.sql.gz", -1, "gzip --compression-level must be between 0 and 9.", undefined],
    ["dump.sql.gz", 10, "gzip --compression-level must be between 0 and 9.", undefined],
    ["dump.sql.zst", 0, "zstd --compression-level must be between 1 and 22.", undefined],
    ["dump.sql.zst", 23, "zstd --compression-level must be between 1 and 22.", undefined],
    ["dump.sql", 1, "--compression-level cannot be used with an uncompressed export.", undefined],
    ["dump.sql.gz", 1.5, "--compression-level must be an integer.", undefined],
    ["dump.sql.gz", Number.NaN, "--compression-level must be an integer.", undefined],
    ["dump.sql.gz", Number.POSITIVE_INFINITY, "--compression-level must be an integer.", undefined],
    ["dump.sql.gz", Number.MAX_SAFE_INTEGER + 1, "--compression-level must be an integer.", undefined],
    ["dump.sql", Number.NaN, "--compression-level must be an integer.", undefined],
    ["-", 1, "--compression-level cannot be used with an uncompressed export.", undefined],
    ["-", 10, "gzip --compression-level must be between 0 and 9.", "gzip"],
    ["-", 0, "zstd --compression-level must be between 1 and 22.", "zstd"],
  ] as const)(
    "rejects %s level %p before any execution",
    async (file, compressionLevel, message, compression) => {
      // Given
      const harness = makeSqlTestDeps({ password: "secret" });

      // When
      const exit = await Effect.runPromiseExit(
        executeDbCommand(harness.deps, {
          action: "export",
          yes: true,
          file,
          compressionLevel,
          ...(compression === undefined ? {} : { compression }),
        }),
      );

      // Then
      if (!Exit.isFailure(exit)) throw new Error("expected input validation failure");
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(CommandInputValidationError);
      expect(error).toMatchObject({
        _tag: "CommandInputValidationError",
        target: "db:export",
        field: "compression-level",
        kind: "flag",
        reason: "constraint",
        message,
      });
      expect(harness.transfers()).toEqual([]);
      expect(harness.execs()).toEqual([]);
      expect(harness.published()).toEqual([]);
      expect(harness.lifecycle()).toEqual([]);
    },
  );

  test.each([
    ["dump.sql.gz", 0, undefined],
    ["dump.sql.gz", 9, undefined],
    ["dump.sql.zst", 1, undefined],
    ["dump.sql.zst", 22, undefined],
    [undefined, 0, undefined],
  ] as const)("accepts %s level %p at the input boundary", async (file, compressionLevel) => {
    // Given
    const input = {
      action: "export",
      yes: true,
      compressionLevel,
      ...(file === undefined ? {} : { file }),
    } as const;

    // When
    const exit = await Effect.runPromiseExit(validateExportCompression(input));

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  test.each(["dump.sql.gz", "dump.sql.zst", "dump.sql"])(
    "keeps the default when omitted for %s",
    async (file) => {
      // Given
      const input = dbInputFromCommand("export", { argv: [], parsedArgv: [], flags: {}, args: { file } });

      // When
      const exit = await Effect.runPromiseExit(validateExportCompression(input));

      // Then
      expect(input).not.toHaveProperty("compressionLevel");
      expect(Exit.isSuccess(exit)).toBe(true);
    },
  );

  test("preserves zero from the flag parser through command input", () => {
    // Given
    const level = exportSpec.flags["compression-level"].parse("0");

    // When
    const input = dbInputFromCommand("export", {
      argv: [],
      parsedArgv: [],
      args: {},
      flags: { "compression-level": level },
    });

    // Then
    expect(input.compressionLevel).toBe(0);
  });

  for (const [compression, file, level] of [
    ["gzip", "dump.sql.gz", 0, undefined],
    ["zstd", "dump.sql.zst", 19, undefined],
  ] as const) {
    test(`writes the requested ${compression} level through the export command pipeline`, async () => {
      // Given
      const harness = makeSqlTestDeps({ password: "secret" });
      const payload = "INSERT INTO items VALUES (1, 'a repeatable database value');\n".repeat(1000);
      const input = dbInputFromCommand("export", {
        argv: [],
        parsedArgv: [],
        args: { file },
        flags: { yes: true, "compression-level": exportSpec.flags["compression-level"].parse(String(level)) },
      });
      const expected = await new Response(
        new Blob([payload]).stream().pipeThrough(new CompressionStream(compression, { level })),
      ).bytes();

      // When
      const result = await Effect.runPromise(
        executeDbCommand(
          {
            ...harness.deps,
            transfer: (spec) =>
              Effect.promise(async () => {
                if (spec.to._tag !== "hostPath") throw new Error("expected a host dump destination");
                await Bun.write(spec.to.path, payload);
                return { accelerated: false, sizeBytes: payload.length };
              }),
          },
          input,
        ),
      );

      // Then
      if (result.file === undefined) throw new Error("expected an exported file");
      expect(await Bun.file(result.file).bytes()).toEqual(new Uint8Array(expected));
      expect(result.sizeBytes).toBe(expected.byteLength);
      expect(
        await new Response(
          Bun.file(result.file).stream().pipeThrough(new DecompressionStream(compression)),
        ).text(),
      ).toBe(payload);
    });
  }
});

describe("export --compression", () => {
  test.each(["dump.sql", "dump.sql.gz", undefined])(
    "is refused for a file export (%s) before any execution",
    async (file) => {
      // Given
      const harness = makeSqlTestDeps({ password: "secret" });
      // When
      const exit = await Effect.runPromiseExit(
        executeDbCommand(harness.deps, {
          action: "export",
          yes: true,
          compression: "gzip",
          ...(file === undefined ? {} : { file }),
        }),
      );
      // Then
      const error = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined;
      expect(error).toMatchObject({
        _tag: "CommandInputValidationError",
        field: "compression",
        kind: "flag",
      });
      expect(harness.execs()).toEqual([]);
    },
  );

  test("accepts a level that matches the compression chosen for stdout", async () => {
    // Given
    const input = {
      action: "export",
      yes: true,
      file: "-",
      compression: "zstd",
      compressionLevel: 19,
    } as const;
    // When
    const exit = await Effect.runPromiseExit(validateExportCompression(input));
    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});
