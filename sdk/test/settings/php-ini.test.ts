import { describe, expect, test } from "bun:test";
import { type SettingsScalar, phpIniDialect, renderSettings } from "@lando/sdk/settings";

const line = (key: string, value: SettingsScalar | ReadonlyArray<SettingsScalar>) => {
  const result = renderSettings(phpIniDialect, { header: "h", entries: { [key]: value } });
  return result._tag === "Rendered" ? result.text.split("\n").slice(1, -1) : result.issues;
};

describe("phpIniDialect values", () => {
  test.each<[string, string, SettingsScalar, string]>([
    ["booleans as On", "display_errors", true, "display_errors = On"],
    ["booleans as Off", "display_errors", false, "display_errors = Off"],
    ["integers as decimals", "max_execution_time", 300, "max_execution_time = 300"],
    ["fractions as decimals", "x.ratio", 0.5, "x.ratio = 0.5"],
    ["exponents expanded", "x.big", 1e21, "x.big = 1000000000000000000000"],
    ["negative zero as 0", "x.zero", -0, "x.zero = 0"],
    ["negative integers", "memory_limit", -1, "memory_limit = -1"],
    ["safe text bare", "upload_max_filesize", "256M", "upload_max_filesize = 256M"],
    ["dotted text bare", "x.version", "1.2.3-rc", "x.version = 1.2.3-rc"],
    [
      "words quoted, since PHP substitutes constant names",
      "xdebug.start_with_request",
      "trigger",
      "xdebug.start_with_request = 'trigger'",
    ],
    [
      "mixed-case constant-shaped words quoted",
      "x.proto",
      "CURL_SSLVERSION_TLSv1_2",
      "x.proto = 'CURL_SSLVERSION_TLSv1_2'",
    ],
    ["upper-case words quoted", "date.timezone", "UTC", "date.timezone = 'UTC'"],
    ["reserved words quoted", "xdebug.mode", "off", "xdebug.mode = 'off'"],
    [
      "reserved words in any case quoted",
      "session.cookie_samesite",
      "None",
      "session.cookie_samesite = 'None'",
    ],
    ["empty text quoted", "x.empty", "", "x.empty = ''"],
    [
      "paths single-quoted",
      "sendmail_path",
      "/usr/sbin/sendmail -t -i",
      "sendmail_path = '/usr/sbin/sendmail -t -i'",
    ],
    ['; = and " single-quoted', "x.text", 'a;b="c"', "x.text = 'a;b=\"c\"'"],
    ["backslashes raw in single quotes", "x.path", "C:\\temp\\", "x.path = 'C:\\temp\\'"],
    ["${...} raw in single quotes", "x.literal", "${HOME}/x", "x.literal = '${HOME}/x'"],
    ["single quote in double quotes", "x.quote", "it's", 'x.quote = "it\'s"'],
    ["double-quote escapes", "x.both", 'it\'s "a" \\ b', 'x.both = "it\'s \\"a\\" \\\\ b"'],
    [
      "error_reporting expression bare",
      "error_reporting",
      "E_ALL & ~E_DEPRECATED",
      "error_reporting = E_ALL & ~E_DEPRECATED",
    ],
    [
      "error_reporting grouping bare",
      "error_reporting",
      "(E_ALL ^ E_NOTICE) | E_STRICT",
      "error_reporting = (E_ALL ^ E_NOTICE) | E_STRICT",
    ],
    ["error_reporting integer text bare", "error_reporting", "-1", "error_reporting = -1"],
  ])("writes %s", (_name, key, value, expected) => {
    // Given / When / Then
    expect(line(key, value)).toEqual([expected]);
  });

  test("evaluates constant expressions only for error_reporting", () => {
    // Given / When / Then
    expect(line("x.flags", "E_ALL & ~E_DEPRECATED")).toEqual(["x.flags = 'E_ALL & ~E_DEPRECATED'"]);
  });

  test.each(["E_ALL &", "(E_ALL", "E_ALL)", "e_all", "E_ALL && E_NOTICE", "E_ALL; x"])(
    "refuses error_reporting %j that is not a constant expression",
    (value) => {
      // Given / When / Then
      expect(line("error_reporting", value)).toEqual([
        expect.objectContaining({ path: ["error_reporting"], reason: "settings.value" }),
      ]);
    },
  );

  test("refuses text with both a single quote and ${", () => {
    // Given / When / Then
    expect(line("x.text", "it's ${HOME}")).toEqual([
      expect.objectContaining({ path: ["x.text"], reason: "settings.unrepresentable" }),
    ]);
  });
});

describe("phpIniDialect lists and keys", () => {
  test.each(["extension", "zend_extension"])("repeats %s once per list element", (key) => {
    // Given / When / Then
    expect(line(key, ["opcache", "/opt/x.so"])).toEqual([`${key} = 'opcache'`, `${key} = '/opt/x.so'`]);
  });

  test("refuses a list for any other directive", () => {
    // Given / When / Then
    expect(line("memory_limit", ["1G"])).toEqual([
      expect.objectContaining({ path: ["memory_limit"], reason: "settings.not-repeatable" }),
    ]);
  });

  test.each(["date timezone", ".date", "date.", "date..timezone", "1st", "a[]", "on", "TRUE"])(
    "refuses directive name %j",
    (key) => {
      // Given / When / Then
      expect(line(key, "1")).toEqual([expect.objectContaining({ path: [key], reason: "settings.key" })]);
    },
  );

  test.each(["date.timezone", "_x", "opcache.jit-buffer", "xdebug.start_with_request"])(
    "accepts directive name %j",
    (key) => {
      // Given / When / Then
      expect(line(key, "1")).toEqual([`${key} = 1`]);
    },
  );
});
