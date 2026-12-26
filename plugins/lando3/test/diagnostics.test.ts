import { describe, expect, test } from "bun:test";
import { type ConfigTranslateDiagnostic, ConfigTranslateSourceId } from "@lando/sdk/schema";
import type { LegacyOccurrence } from "../src/contract.ts";
import {
  dedupeDiagnostics,
  generatedRecipe,
  invalidOptionValue,
  orderDiagnostics,
  recipeSetting,
  unsupportedRecipe,
} from "../src/diagnostics.ts";

const sourceId = ConfigTranslateSourceId.make(".lando.yml");
const occurrence: LegacyOccurrence = {
  sourceId,
  layer: "canonical",
  keyPath: ["original"],
  span: {
    start: { line: 4, column: 3, offset: 20 },
    end: { line: 4, column: 12, offset: 29 },
  },
};
describe("recipe diagnostics", () => {
  test("reports a dropped config key", () => {
    const result = recipeSetting({ kind: "dropped", message: "Gone.", remediation: "Add it.", occurrence });
    expect(result).toEqual({
      kind: "dropped",
      sourceId: ConfigTranslateSourceId.make(".lando.yml"),
      keyPath: ["original"],
      span: { start: { line: 4, column: 3 }, end: { line: 4, column: 12 } },
      message: "Gone.",
      remediation: "Add it.",
    });
  });

  test("reports an invalid option with allowed values in supplied order", () => {
    const result = invalidOptionValue({
      recipeId: "drupal",
      legacyKey: "php",
      option: "phpVersion",
      descriptor: { kind: "enum", values: ["8.4", "8.3"] },
      occurrence,
    });
    expect(result).toEqual({
      kind: "unsupported",
      sourceId: ConfigTranslateSourceId.make(".lando.yml"),
      keyPath: ["config", "php"],
      span: { start: { line: 4, column: 3 }, end: { line: 4, column: 12 } },
      message:
        "config.php is not a supported value for the Lando 4 drupal recipe option phpVersion. Allowed values: 8.4, 8.3.",
      remediation: expect.any(String),
    });
  });

  test("reports a free-form option without an allowed-values list", () => {
    const result = invalidOptionValue({
      recipeId: "drupal",
      legacyKey: "webroot",
      option: "webroot",
      descriptor: { kind: "string", pattern: "^[a-z]+$" },
      occurrence,
    });
    expect(result).toMatchObject({ kind: "unsupported", keyPath: ["config", "webroot"] });
  });

  test("reports a boolean option without calling it a string", () => {
    const result = invalidOptionValue({
      recipeId: "wordpress",
      legacyKey: "redis",
      option: "redis",
      descriptor: { kind: "boolean" },
      occurrence,
    });
    expect(result.message).toBe(
      "config.redis must be true or false for the Lando 4 wordpress recipe option redis.",
    );
  });

  test("reports an unsupported hosting-platform recipe", () => {
    const result = unsupportedRecipe({ legacyId: "pantheon", reason: "hoster", occurrence });
    expect(result).toEqual({
      kind: "unsupported",
      sourceId: ConfigTranslateSourceId.make(".lando.yml"),
      keyPath: ["recipe"],
      span: { start: { line: 4, column: 3 }, end: { line: 4, column: 12 } },
      message: "recipe pantheon is a hosting-platform recipe with no Lando 4 counterpart.",
      remediation:
        "Run the app with Lando 3 or replace the recipe with explicit v4 services before conversion.",
    });
  });

  test("uses distinct reason messages with identical remediation", () => {
    const reasons = ["hoster", "unknown", "non-string", "no-v4-version"] as const;
    const results = reasons.map((reason) => unsupportedRecipe({ legacyId: "legacy", reason, occurrence }));
    expect(results.map((result) => result.message)).toEqual([
      "recipe legacy is a hosting-platform recipe with no Lando 4 counterpart.",
      "recipe legacy is not a Lando 3 recipe that Lando 4 can convert.",
      "recipe must be a plain string id.",
      "recipe legacy targets a major version Lando 4 does not ship.",
    ]);
    for (const result of results) {
      expect(result.remediation).toBe(
        "Run the app with Lando 3 or replace the recipe with explicit v4 services before conversion.",
      );
    }
  });

  test("reports a generated recipe", () => {
    const result = generatedRecipe({ recipeId: "drupal", occurrence });
    expect(result).toEqual({
      kind: "generated",
      sourceId: ConfigTranslateSourceId.make(".lando.yml"),
      keyPath: ["recipe"],
      span: { start: { line: 4, column: 3 }, end: { line: 4, column: 12 } },
      message: "Lando 4 recipe drupal generated this layer from the Lando 3 recipe and config.",
      remediation: "Review the generated services before starting the app.",
    });
  });

  test("every constructor supplies remediation and single-line text without a span", () => {
    const unlocated = { ...occurrence, span: undefined };
    const results = [
      recipeSetting({ kind: "dropped", message: "Gone.", remediation: "Add it.", occurrence: unlocated }),
      invalidOptionValue({
        recipeId: "drupal",
        legacyKey: "php",
        option: "php",
        descriptor: { kind: "enum", values: ["8.3"] },
        occurrence: unlocated,
      }),
      unsupportedRecipe({ legacyId: "legacy", reason: "unknown", occurrence: unlocated }),
      generatedRecipe({ recipeId: "drupal", occurrence: unlocated }),
    ];
    for (const result of results) {
      expect(result.remediation).toBeDefined();
      expect(result.remediation?.trim().length).toBeGreaterThan(0);
      expect(result.message).not.toMatch(/[\r\n]/u);
      expect(result.span).toBeUndefined();
    }
  });
});

describe("canonical diagnostics", () => {
  test("orders by rank, present span, line, column, path, then original index", () => {
    const a = ConfigTranslateSourceId.make("a");
    const b = ConfigTranslateSourceId.make("b");
    const c = ConfigTranslateSourceId.make("c");
    const diagnostic = (
      message: string,
      fields: Partial<ConfigTranslateDiagnostic>,
    ): ConfigTranslateDiagnostic => ({
      kind: "generated",
      sourceId: b,
      keyPath: ["recipe"],
      message,
      remediation: "Review.",
      ...fields,
    });
    const firstRank = diagnostic("first rank", { sourceId: a });
    const lastRank = diagnostic("last rank", { sourceId: c, span: { start: { line: 1, column: 1 } } });
    const missing = diagnostic("missing span", { keyPath: ["a"] });
    const missingZ = diagnostic("missing span z", { keyPath: ["z"] });
    const earlierLine = diagnostic("earlier line", { span: { start: { line: 1, column: 99 } } });
    const earlierColumn = diagnostic("earlier column", { span: { start: { line: 2, column: 1 } } });
    const pathA = diagnostic("path a", { keyPath: ["config", "a"], span: { start: { line: 2, column: 3 } } });
    const equalFirst = diagnostic("equal first", { span: { start: { line: 2, column: 3 } } });
    const equalSecond = { ...equalFirst, message: "equal second", kind: "unsupported" as const };
    const input = Object.freeze([
      missingZ,
      lastRank,
      equalFirst,
      earlierColumn,
      missing,
      equalSecond,
      pathA,
      firstRank,
      earlierLine,
    ]);
    const ranks = new Map([
      [a, 0],
      [b, 1],
      [c, 2],
    ]);
    const result = orderDiagnostics(input, (id) => ranks.get(id) ?? 3);
    expect(result).toEqual([
      firstRank,
      missing,
      missingZ,
      earlierLine,
      earlierColumn,
      pathA,
      equalFirst,
      equalSecond,
      lastRank,
    ]);
  });

  test("drops exact repeats, and keeps another message, kind, or place", () => {
    const first = recipeSetting({ kind: "dropped", message: "Gone.", remediation: "Add it.", occurrence });
    const { span: _span, ...unlocated } = first;
    const duplicate = { ...unlocated };
    const otherMessage = { ...first, message: "Later message" };
    const otherKind = { ...first, kind: "unsupported" as const };
    const otherSource = { ...first, sourceId: ConfigTranslateSourceId.make("other") };
    const dotted = { ...first, keyPath: ["a.b"] };
    const nested = { ...first, keyPath: ["a", "b"] };
    const numeric = { ...first, keyPath: [1] };
    const string = { ...first, keyPath: ["1"] };
    const result = dedupeDiagnostics(
      Object.freeze([
        first,
        duplicate,
        otherMessage,
        otherKind,
        otherSource,
        dotted,
        nested,
        numeric,
        string,
      ]),
    );
    expect(result).toEqual([first, otherMessage, otherKind, otherSource, dotted, nested, numeric, string]);
    expect(result[0]).toBe(first);
  });

  test("keeps each different thing one key generated", () => {
    const recipe = generatedRecipe({ recipeId: "mean", occurrence });
    const port = { ...recipe, message: "Kept port 80." };
    expect(dedupeDiagnostics([recipe, port, { ...recipe }, { ...port }])).toEqual([recipe, port]);
  });
});
