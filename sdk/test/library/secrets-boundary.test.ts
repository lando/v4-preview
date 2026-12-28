import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const importSpecifiersOf = (source: string): string[] =>
  Array.from(
    source.matchAll(/import(?:\s+type)?[\s\S]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gu),
    (match) => match[1] ?? match[2],
  ).filter((value): value is string => value !== undefined);

describe("@lando/sdk/secrets import boundary", () => {
  test("the profiles primitive imports only pure sibling redaction modules", async () => {
    const source = await readFile(new URL("../../src/secrets/redactor-profiles.ts", import.meta.url), "utf8");
    const specifiers = importSpecifiersOf(source);

    expect(specifiers).toEqual([
      "./bounded-redaction.ts",
      "./inspection.ts",
      "./line-merges.ts",
      "./redactor.ts",
      "./secret-names.ts",
      "./secret-readings.ts",
      "./secret-scanner.ts",
      "./transcript-redaction.ts",
      "./url-userinfo.ts",
      "./value-redaction.ts",
    ]);
  });

  test("stays free of Effect runtime, Node/Bun IO, and core internals", async () => {
    for (const file of [
      "../../src/secrets/index.ts",
      "../../src/secrets/inspection.ts",
      "../../src/secrets/bounded-redaction.ts",
      "../../src/secrets/json-literals.ts",
      "../../src/secrets/line-merges.ts",
      "../../src/secrets/env-placeholder.ts",
      "../../src/secrets/literal-matcher.ts",
      "../../src/secrets/payload-redactor.ts",
      "../../src/secrets/redactor-profiles.ts",
      "../../src/secrets/redactor.ts",
      "../../src/secrets/secret-bearer.ts",
      "../../src/secrets/secret-grammar.ts",
      "../../src/secrets/secret-constructs.ts",
      "../../src/secrets/secret-lexeme.ts",
      "../../src/secrets/secret-names.ts",
      "../../src/secrets/secret-readings.ts",
      "../../src/secrets/secret-scanner.ts",
      "../../src/secrets/secret-spans.ts",
      "../../src/secrets/secret-value-mask.ts",
      "../../src/secrets/secret-value-view.ts",
      "../../src/secrets/secret-yaml-key.ts",
      "../../src/secrets/shell-word-spans.ts",
      "../../src/secrets/transcript-redaction.ts",
      "../../src/secrets/url-userinfo.ts",
      "../../src/secrets/value-redaction.ts",
    ]) {
      const source = await readFile(new URL(file, import.meta.url), "utf8");
      const specifiers = importSpecifiersOf(source);

      for (const specifier of specifiers) {
        expect(specifier.startsWith("node:")).toBe(false);
        expect(specifier.startsWith("bun:")).toBe(false);
        expect(specifier).not.toBe("effect");
        expect(specifier.startsWith("@lando/core")).toBe(false);
        expect(specifier.startsWith("@lando/sdk")).toBe(false);
      }

      expect(source).not.toMatch(/\b(?:Context|Layer|Runtime|ManagedRuntime)\b/u);
    }
  });
});
