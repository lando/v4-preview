import { describe, expect, test } from "bun:test";

import type { ColorMode } from "@lando/sdk/schema";

import { resolveColorMode } from "../../src/cli/color-selection.ts";

type Env = Readonly<Record<string, string | undefined>>;

describe("resolveColorMode precedence", () => {
  test.each([
    { argv: [], env: {}, config: undefined, mode: "auto" },
    { argv: [], env: { NO_COLOR: "1" }, config: undefined, mode: "never" },
    { argv: [], env: { TERM: "dumb" }, config: undefined, mode: "never" },
    { argv: [], env: { FORCE_COLOR: "1" }, config: undefined, mode: "always" },
    { argv: [], env: { CLICOLOR_FORCE: "1", NO_COLOR: "1" }, config: undefined, mode: "never" },
    { argv: [], env: { NO_COLOR: "1" }, config: "always", mode: "always" },
    { argv: [], env: { FORCE_COLOR: "1" }, config: "never", mode: "never" },
    { argv: [], env: { FORCE_COLOR: "1" }, config: "auto", mode: "always" },
    { argv: [], env: { FORCE_COLOR: "1" }, config: "sometimes", mode: "always" },
    { argv: [], env: { LANDO_COLOR: "never" }, config: "always", mode: "never" },
    { argv: [], env: { LANDO_COLOR: "auto" }, config: "never", mode: "auto" },
    { argv: [], env: { LANDO_COLOR: "" }, config: "never", mode: "never" },
    { argv: [], env: { LANDO_COLOR: "always", TERM: "dumb" }, config: undefined, mode: "always" },
    {
      argv: ["--color=always"],
      env: { LANDO_COLOR: "never", NO_COLOR: "1" },
      config: "never",
      mode: "always",
    },
    { argv: ["--color", "never"], env: { LANDO_COLOR: "always" }, config: undefined, mode: "never" },
    { argv: ["--color=auto"], env: { LANDO_COLOR: "never" }, config: "never", mode: "auto" },
    { argv: ["--color=auto"], env: { NO_COLOR: "1" }, config: "always", mode: "never" },
    { argv: ["--color=never", "--color=always"], env: {}, config: undefined, mode: "always" },
  ] satisfies ReadonlyArray<{
    argv: ReadonlyArray<string>;
    env: Env;
    config: string | undefined;
    mode: ColorMode;
  }>)("$argv with $env and config $config selects $mode", ({ argv, env, config, mode }) => {
    expect(resolveColorMode({ argv, env, configValue: config }).mode).toBe(mode);
  });

  test("removes only its own flag from the remaining argv", () => {
    const result = resolveColorMode({
      argv: ["start", "--color", "never", "--renderer=plain", "--", "--color=always"],
      env: {},
    });
    expect(result.remainingArgv).toEqual(["start", "--renderer=plain", "--", "--color=always"]);
  });
});

describe("resolveColorMode failures", () => {
  test.each([
    [["--color=sometimes"], {}, "flag", "sometimes"],
    [["--color="], {}, "flag", ""],
    [["--color"], {}, "flag", ""],
    [["--color", "--verbose"], {}, "flag", ""],
    [[], { LANDO_COLOR: "sometimes" }, "env", "sometimes"],
  ] as const)("rejects %j with %j as a %s selection error", (argv, env, source, value) => {
    expect(() => resolveColorMode({ argv, env })).toThrow(
      expect.objectContaining({
        _tag: "ColorSelectionError",
        source,
        value,
        remediation: expect.stringContaining("--color=<value>"),
      }),
    );
  });

  test("a valid flag outranks an unsupported LANDO_COLOR", () => {
    expect(resolveColorMode({ argv: ["--color=never"], env: { LANDO_COLOR: "sometimes" } }).mode).toBe(
      "never",
    );
  });
});
