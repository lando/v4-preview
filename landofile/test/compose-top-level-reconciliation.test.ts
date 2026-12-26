import { describe, expect, test } from "bun:test";
import { composeTopLevelDispositions } from "@lando/sdk/landofile";

import {
  COMPOSE_DEPRECATED_TOP_LEVEL_KEYS,
  COMPOSE_EXTENSION_TOP_LEVEL_PATTERN,
  COMPOSE_TOP_LEVEL_KEYS,
  LandofileShape,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

// Compose names its fragments with `include`; a Landofile names them with `includes`.
const COMPOSE_FRAGMENT_ONLY_KEYS = ["include"];

describe("Compose top-level classification reconciliation", () => {
  test("the matrix accepts the Landofile's Compose keys plus the fragment-only ones", () => {
    // Given
    const expected = new Set(
      Object.entries(composeTopLevelDispositions)
        .filter(([, entry]) => entry.disposition === "normalized" || entry.disposition === "preserved")
        .map(([key]) => key)
        .filter((key) => !key.includes("."))
        .filter((key) => key !== COMPOSE_EXTENSION_TOP_LEVEL_PATTERN)
        .filter((key) => COMPOSE_DEPRECATED_TOP_LEVEL_KEYS.every((deprecatedKey) => deprecatedKey !== key)),
    );

    // When
    const actual = new Set<string>([...COMPOSE_TOP_LEVEL_KEYS, ...COMPOSE_FRAGMENT_ONLY_KEYS]);

    // Then
    expect(actual).toEqual(expected);
  });

  test("every rejected top-level disposition is rejected by production schema decode", () => {
    // Given
    const rejectedKeys = Object.entries(composeTopLevelDispositions)
      .filter(([, entry]) => entry.disposition === "rejected")
      .map(([key]) => key);
    const decode = Schema.decodeUnknownResult(LandofileShape);

    // Then
    expect(rejectedKeys.length).toBeGreaterThan(0);
    for (const key of rejectedKeys) {
      // When
      const value = key
        .split(".")
        .reduceRight<unknown>((child, part) => ({ [part === "*" ? "any" : part]: child }), {});
      const decoded = decode(value, { onExcessProperty: "error" });

      // Then
      expect(Result.isFailure(decoded), key).toBe(true);
    }
  });

  test("the extension pattern matches the matrix wildcard key", () => {
    // Given
    const matrixKeys = new Set(Object.keys(composeTopLevelDispositions));

    // When / Then
    expect(COMPOSE_EXTENSION_TOP_LEVEL_PATTERN).toBe("x-*");
    expect(matrixKeys.has(COMPOSE_EXTENSION_TOP_LEVEL_PATTERN)).toBe(true);
  });

  test("every accepted top-level key decodes through LandofileShape", () => {
    // Given
    const minimalValues: Readonly<Record<string, unknown>> = {
      name: "compose-reconciliation",
      services: {},
      volumes: {},
      networks: {},
      configs: {},
      secrets: {},
    };
    const decode = Schema.decodeUnknownResult(LandofileShape);

    expect(COMPOSE_TOP_LEVEL_KEYS.length).toBeGreaterThan(0);
    for (const key of COMPOSE_TOP_LEVEL_KEYS) {
      // When
      const decoded = decode({ [key]: minimalValues[key] });

      // Then
      expect(Result.isSuccess(decoded), key).toBe(true);
    }
  });

  test.each(COMPOSE_FRAGMENT_ONLY_KEYS)("a Landofile rejects the fragment-only key %s", (key) => {
    const decoded = Schema.decodeUnknownResult(LandofileShape)({ [key]: [] }, { onExcessProperty: "error" });
    expect(Result.isFailure(decoded)).toBe(true);
  });
});
