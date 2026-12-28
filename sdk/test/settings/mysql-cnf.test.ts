import { describe, expect, test } from "bun:test";
import { type SettingsScalar, mysqlCnfDialect, renderSettings } from "@lando/sdk/settings";

const line = (key: string, value: SettingsScalar | ReadonlyArray<SettingsScalar>) => {
  const result = renderSettings(mysqlCnfDialect, { header: "h", entries: { [key]: value } });
  return result._tag === "Rendered" ? result.text.split("\n").slice(1, -1) : result.issues;
};

describe("mysqlCnfDialect", () => {
  test.each<[string, SettingsScalar, string]>([
    ["booleans as ON", true, "ON"],
    ["booleans as OFF", false, "OFF"],
    ["integers as decimals", 268435456, "268435456"],
    ["fractions as decimals", 0.5, "0.5"],
    ["exponents expanded", 1e21, "1000000000000000000000"],
    ["negative zero as 0", -0, "0"],
    ["sizes bare", "256M", "256M"],
    ["character sets bare", "utf8mb4", "utf8mb4"],
    ["collations bare", "utf8mb4_unicode_ci", "utf8mb4_unicode_ci"],
    ["hyphenated words bare", "READ-COMMITTED", "READ-COMMITTED"],
    ["empty text quoted", "", '""'],
    ["comma lists quoted", "STRICT_TRANS_TABLES,NO_ZERO_DATE", '"STRICT_TRANS_TABLES,NO_ZERO_DATE"'],
    ["paths quoted", "/var/log/slow.log", '"/var/log/slow.log"'],
    ["surrounding spaces kept by quotes", " a ", '" a "'],
    ["comment characters quoted", "a#b;c", '"a#b;c"'],
    ["single quotes left alone", "SET NAMES 'utf8mb4'", "\"SET NAMES 'utf8mb4'\""],
    ["double quotes escaped", 'say "hi"', String.raw`"say \"hi\""`],
    ["backslashes doubled, so \\n and \\s stay text", String.raw`C:\new\s`, String.raw`"C:\\new\\s"`],
    ["a trailing backslash doubled", "C:\\", String.raw`"C:\\"`],
    ["a backslash before a quote", '\\"', String.raw`"\\\""`],
  ])("writes %s", (_name, value, expected) => {
    // Given / When / Then
    expect(line("x", value)).toEqual([`x = ${expected}`]);
  });

  test("comments the header with #", () => {
    // Given / When
    const result = renderSettings(mysqlCnfDialect, { header: "Written by Lando.", entries: {} });
    // Then
    expect(result).toEqual({ _tag: "Rendered", text: "# Written by Lando.\n" });
  });

  test("refuses a list for any option", () => {
    // Given / When / Then
    expect(line("plugin_load_add", ["a", "b"])).toEqual([
      expect.objectContaining({ path: ["plugin_load_add"], reason: "settings.not-repeatable" }),
    ]);
  });

  test("refuses text that would start a second line", () => {
    // Given / When / Then
    expect(line("sql_mode", "x\n[client]")).toEqual([
      expect.objectContaining({ path: ["sql_mode"], reason: "settings.unrepresentable" }),
    ]);
  });

  test.each([
    { text: "ASCII", longest: " ".repeat(4088) },
    { text: "two-byte", longest: "é".repeat(2044) },
  ])("refuses a line past the 4094 bytes the server reads at once, in $text text", ({ longest }) => {
    // Given: `x = ` and the two quotes take the other 6 bytes.
    // When / Then
    expect(line("x", longest)).toEqual([`x = "${longest}"`]);
    expect(line("x", `${longest} `)).toEqual([
      expect.objectContaining({ path: ["x"], reason: "settings.unrepresentable" }),
    ]);
  });

  test.each(["max_allowed_packet", "max-allowed-packet", "validate_password.policy"])(
    "accepts option name %j",
    (key) => {
      // Given / When / Then
      expect(line(key, 1)).toEqual([`${key} = 1`]);
    },
  );

  test.each(["", "[mysqld]", "!include", "#x", "a b", "a=b", "1st", "_x", "a.", ".a"])(
    "refuses option name %j",
    (key) => {
      // Given / When / Then
      expect(line(key, 1)).toEqual([expect.objectContaining({ path: [key], reason: "settings.key" })]);
    },
  );
});
