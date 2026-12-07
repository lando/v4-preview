import { describe, expect, test } from "bun:test";
import { envColorMode } from "@lando/renderer/color";

import { resolveColorMode } from "../../src/cli/color-selection.ts";
import { bold, cyan, dim, helpColorMode, reset, shouldStyleHelp } from "../../src/cli/help-style.ts";

describe("shouldStyleHelp", () => {
  test.each([
    [true, "auto", "lando", true],
    [true, "always", undefined, true],
    [true, "never", "lando", false],
    [false, "auto", "lando", false],
    [false, "always", "lando", true],
    [false, "never", "lando", false],
    [true, "auto", "plain", false],
    [false, "always", "verbose", false],
  ] as const)("styles isTTY=%p color=%p renderer=%p: %p", (isTTY, colorMode, rendererMode, expected) => {
    expect(shouldStyleHelp({ isTTY, colorMode, rendererMode })).toBe(expected);
  });
});

const ENV_MATRIX: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
  {},
  { TERM: "dumb" },
  { TERM: "dumb", FORCE_COLOR: "1" },
  { NO_COLOR: "1" },
  { NO_COLOR: "0" },
  { NO_COLOR: "" },
  { NO_COLOR: "", FORCE_COLOR: "1" },
  { FORCE_COLOR: "1" },
  { FORCE_COLOR: "0" },
  { FORCE_COLOR: "false" },
  { FORCE_COLOR: "" },
  { FORCE_COLOR: "0", CLICOLOR_FORCE: "1" },
  { CLICOLOR_FORCE: "1", NO_COLOR: "1" },
  { CLICOLOR_FORCE: "false" },
  { LANDO_COLOR: "always" },
  { LANDO_COLOR: "always", NO_COLOR: "1" },
  { LANDO_COLOR: "never", FORCE_COLOR: "1" },
  { LANDO_COLOR: "auto", NO_COLOR: "1" },
  { LANDO_COLOR: "auto", FORCE_COLOR: "1" },
  { LANDO_COLOR: "", FORCE_COLOR: "1" },
  { LANDO_COLOR: "sometimes", NO_COLOR: "1" },
];

const CONFIG_MATRIX = [undefined, "auto", "always", "never", "sometimes", 1] as const;

describe("helpColorMode parity", () => {
  test.each(ENV_MATRIX)("matches the renderer's environment resolution for %j", (env) => {
    expect(helpColorMode(env)).toBe(envColorMode(env));
  });

  test.each(
    ENV_MATRIX.filter((env) => env.LANDO_COLOR !== "sometimes").flatMap((env) =>
      CONFIG_MATRIX.map((config) => [env, config] as const),
    ),
  )("matches the CLI selection for %j with config %p", (env, config) => {
    const configValue = typeof config === "string" ? config : undefined;
    expect(helpColorMode(env, config)).toBe(resolveColorMode({ argv: [], env, configValue }).mode);
  });
});

describe("SGR helpers", () => {
  test("returns styled strings that contain SGR when applied", () => {
    // Given plain help tokens
    const title = "COMMON";
    const token = "start";
    const extra = "app:start";

    // When wrap helpers are applied
    const boldTitle = bold(title);
    const cyanToken = cyan(token);
    const dimExtra = dim(extra);
    const resetCode = reset();

    // Then each result is a string carrying CSI bytes around the original text
    expect(typeof boldTitle).toBe("string");
    expect(typeof cyanToken).toBe("string");
    expect(typeof dimExtra).toBe("string");
    expect(typeof resetCode).toBe("string");
    expect(boldTitle).toContain("\x1b[");
    expect(boldTitle).toContain(title);
    expect(cyanToken).toContain("\x1b[");
    expect(cyanToken).toContain(token);
    expect(dimExtra).toContain("\x1b[");
    expect(dimExtra).toContain(extra);
    expect(resetCode).toContain("\x1b[");
  });
});
