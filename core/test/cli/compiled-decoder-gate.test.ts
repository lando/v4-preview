import { describe, expect, test } from "bun:test";

import { Schema } from "effect";
import { fingerprintCompiledDecoderAsts } from "../../src/cli/compiled-decoder-fingerprint.ts";
import { installCurrentCompiledDecoders } from "../../src/cli/compiled-decoder-gate.ts";

const asts = [Schema.Struct({ name: Schema.String }).ast];

describe("compiled decoder gate", () => {
  test("source mode skips installation and warns when the generated fingerprint is stale", () => {
    // Given a generated module built from other schemas and a warning sink.
    let installed: ReadonlyArray<unknown> | undefined;
    const warnings: string[] = [];

    // When the gate runs in source mode.
    const result = installCurrentCompiledDecoders({
      generated: {
        install: (received) => {
          installed = received;
        },
        fingerprint: "different-schema-fingerprint",
      },
      asts,
      compiledEntry: false,
      warn: (line) => warnings.push(line),
    });

    // Then decoders stay interpreted and the remediation is reported once.
    expect(result).toBe("stale");
    expect(installed).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("bun run codegen");
  });

  test("source mode warns once across repeated invocations with a stale module", () => {
    // Given one process that dispatches several invocations against the same stale module.
    const processAsts = [Schema.Struct({ id: Schema.Number }).ast];
    const warnings: string[] = [];
    const run = () =>
      installCurrentCompiledDecoders({
        generated: { install: () => undefined, fingerprint: "different-schema-fingerprint" },
        asts: processAsts,
        compiledEntry: false,
        warn: (line) => warnings.push(line),
      });

    // When the gate runs for each invocation.
    const results = [run(), run(), run()];

    // Then every invocation stays interpreted, but the warning appears only once.
    expect(results).toEqual(["stale", "stale", "stale"]);
    expect(warnings).toHaveLength(1);
  });

  test("source mode installs decoders when the generated fingerprint matches", () => {
    // Given a generated module whose fingerprint matches the live ASTs.
    let installed: ReadonlyArray<unknown> | undefined;
    const warnings: string[] = [];

    // When the gate runs in source mode.
    const result = installCurrentCompiledDecoders({
      generated: {
        install: (received) => {
          installed = received;
        },
        fingerprint: fingerprintCompiledDecoderAsts(asts),
      },
      asts,
      compiledEntry: false,
      warn: (line) => warnings.push(line),
    });

    // Then the generated decoders are installed without a warning.
    expect(result).toBe("installed");
    expect(installed).toBe(asts);
    expect(warnings).toEqual([]);
  });

  test("compiled mode installs unconditionally without reading the fingerprint", () => {
    // Given a generated module whose fingerprint cannot even be read.
    let installed: ReadonlyArray<unknown> | undefined;

    // When the gate runs in the compiled entry.
    const result = installCurrentCompiledDecoders({
      generated: {
        install: (received) => {
          installed = received;
        },
        get fingerprint(): string {
          throw new Error("compiled mode must not read the generated fingerprint");
        },
      },
      asts,
      compiledEntry: true,
      warn: () => {
        throw new Error("compiled mode must not warn");
      },
    });

    // Then installation proceeds without touching the fingerprint or warning sink.
    expect(result).toBe("installed");
    expect(installed).toBe(asts);
  });
});
