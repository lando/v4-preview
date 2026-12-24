import { describe, expect, test } from "bun:test";
import { configKeyAcceptsBoolean } from "../../src/config-write/key-schema.ts";

describe("configKeyAcceptsBoolean", () => {
  test.each([
    [["services", "app", "xdebug"], true, true],
    [["services", "app", "xdebug"], false, true],
    [["services", "app", "composer"], false, true],
    // composer accepts only the `false` literal, never boolean true.
    [["services", "app", "composer"], true, false],
    [["services", "app", "dbClient"], true, false],
    [["services", "app", "ini", "display_errors"], false, true],
    [["services", "app", "environment", "FLAG"], false, true],
    [["services", "app", "healthcheck", "disable"], true, true],
    [["services", "app", "persist"], true, true],
    [["variants", 0, "when"], false, true],
    [["variants", 0, "config", "services", "app", "xdebug"], false, true],
    // String-only, object, extension, recipe-option, and unknown keys never
    // reorder interpretation.
    [["services", "app", "type"], false, false],
    [["services", "app"], false, false],
    [["services", "app", "schedule", 0], false, false],
    [["services", "app", "x-custom"], false, false],
    [["recipe", "options", "testing"], false, false],
    [["services", "app", "nope"], false, false],
    [["name"], false, false],
  ] as const)("LandofileShape %j accepts %s: %s", (path, value, expected) => {
    expect(configKeyAcceptsBoolean("LandofileShape", [...path], value)).toBe(expected);
  });

  test("installation config boolean keys accept booleans", () => {
    expect(configKeyAcceptsBoolean("GlobalConfig", ["telemetry", "enabled"], false)).toBe(true);
    expect(configKeyAcceptsBoolean("GlobalConfig", ["telemetry", "enabled"], true)).toBe(true);
  });
});
