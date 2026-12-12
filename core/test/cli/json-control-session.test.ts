import { describe, expect, test } from "bun:test";

import { extractFormatFlags, resolveJsonControl } from "../../src/cli/format-flags.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";

describe("default json control selection", () => {
  test("defaults to off with no jq expression", () => {
    expect(DEFAULT_CLI_OUTPUT_SELECTION.jsonControl).toEqual({ mode: "off" });
    expect(DEFAULT_CLI_OUTPUT_SELECTION.jqExpression).toBeUndefined();
  });
});

describe("resolveJsonControl", () => {
  test("returns off when --json is absent", () => {
    // Given argv with no json shortcut.
    const extracted = extractFormatFlags(["meta:version"]);

    // When control is resolved.
    const control = resolveJsonControl(extracted);

    // Then mode is off.
    expect(control).toEqual({ mode: "off" });
  });

  test("returns list when bare --json is present", () => {
    // Given a resolved command plus bare --json.
    const extracted = extractFormatFlags(["meta:version", "--json"]);

    // When control is resolved.
    const control = resolveJsonControl(extracted);

    // Then mode is list.
    expect(control).toEqual({ mode: "list" });
  });

  test("returns keys when --json=k1,k2 is present", () => {
    // Given equals-form field list.
    const extracted = extractFormatFlags(["meta:version", "--json=core,bun"]);

    // When control is resolved.
    const control = resolveJsonControl(extracted);

    // Then mode is keys with those fields.
    expect(control).toEqual({ mode: "keys", keys: ["core", "bun"] });
  });

  test("returns off for boolean-only -j", () => {
    // Given -j, which is a format shortcut rather than list-mode.
    const extracted = extractFormatFlags(["meta:version", "-j"]);

    // When control is resolved.
    const control = resolveJsonControl(extracted);

    // Then mode stays off so the command still runs.
    expect(control).toEqual({ mode: "off" });
  });
});
