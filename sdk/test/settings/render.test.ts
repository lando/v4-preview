import { describe, expect, test } from "bun:test";
import {
  type SettingsEntries,
  type SettingsRendering,
  phpIniDialect,
  renderSettings,
} from "@lando/sdk/settings";

const HEADER = "Written by a test.";

const render = (entries: SettingsEntries): SettingsRendering =>
  renderSettings(phpIniDialect, { header: HEADER, entries });

const renderedLines = (entries: SettingsEntries): ReadonlyArray<string> => {
  const result = render(entries);
  if (result._tag !== "Rendered") throw new Error(JSON.stringify(result.issues));
  return result.text.split("\n").slice(1, -1);
};

const issuesOf = (entries: SettingsEntries) => {
  const result = render(entries);
  if (result._tag !== "Invalid") throw new Error(`expected issues, rendered ${JSON.stringify(result.text)}`);
  return result.issues;
};

describe("renderSettings: injection safety", () => {
  test.each([
    ["line feed", "a\nextension = evil.so"],
    ["carriage return", "a\rb"],
    ["NUL", "a\u0000b"],
    ["DEL", "a\u007fb"],
    ["C1 next line", "a\u0085b"],
    ["unpaired surrogate", "a\uD800b"],
  ])("refuses a value containing a %s and writes nothing", (_name, value) => {
    // Given / When
    const issues = issuesOf({ "date.timezone": value, memory_limit: "1G" });
    // Then
    expect(issues).toEqual([
      expect.objectContaining({ path: ["date.timezone"], reason: "settings.unrepresentable" }),
    ]);
  });

  test("refuses a key containing a newline", () => {
    // Given / When
    const issues = issuesOf({ "a\nb": "1" });
    // Then
    expect(issues).toEqual([expect.objectContaining({ path: ["a\nb"], reason: "settings.unrepresentable" })]);
  });

  test("writes exactly one line per entry, one per list element", () => {
    // Given: three scalars and a two-element repeatable list.
    const entries = {
      memory_limit: "1G",
      extension: ["redis", "apcu"],
      "date.timezone": "America/New_York",
      display_errors: false,
    };
    // When
    const lines = renderedLines(entries);
    // Then
    expect(lines).toHaveLength(5);
    expect(lines.every((line) => /^[a-z_.]+ = /u.test(line))).toBe(true);
  });
});

describe("renderSettings: determinism", () => {
  test("sorts keys by code unit and keeps list order, independent of insertion order", () => {
    // Given: the same settings inserted in two orders, with an upper-case key.
    const forward = { "xdebug.mode": "debug", Zend: 1, extension: ["b", "a"], "date.timezone": "UTC" };
    const backward = { "date.timezone": "UTC", extension: ["b", "a"], Zend: 1, "xdebug.mode": "debug" };
    // When
    const first = render(forward);
    const second = render(backward);
    // Then
    expect(first).toEqual(second);
    expect(renderedLines(forward)).toEqual([
      "Zend = 1",
      "date.timezone = 'UTC'",
      "extension = 'b'",
      "extension = 'a'",
      "xdebug.mode = 'debug'",
    ]);
  });

  test("starts with the constant header as comment lines", () => {
    // Given / When
    const result = renderSettings(phpIniDialect, { header: "one\n\ntwo", entries: { a: 1 } });
    // Then
    expect(result).toEqual({ _tag: "Rendered", text: "; one\n;\n; two\na = 1\n" });
  });
});

describe("renderSettings: totality", () => {
  test("returns every issue with its authored path", () => {
    // Given: a bad key, a bad list element, a non-repeatable list, and an unrepresentable string.
    const entries = {
      "bad key": "1",
      extension: ["ok", "x\ny"],
      memory_limit: ["1G", "2G"],
      "date.timezone": "it's ${HOME}",
    };
    // When
    const issues = issuesOf(entries);
    // Then
    expect(issues.map(({ path, reason }) => ({ path, reason }))).toEqual([
      { path: ["bad key"], reason: "settings.key" },
      { path: ["date.timezone"], reason: "settings.unrepresentable" },
      { path: ["extension", 1], reason: "settings.unrepresentable" },
      { path: ["memory_limit"], reason: "settings.not-repeatable" },
    ]);
  });
});
