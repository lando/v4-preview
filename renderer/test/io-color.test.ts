import { expect, test } from "bun:test";
import { Socket } from "node:net";
import { isDumbTerminal } from "@lando/renderer";
import {
  createBufferedRendererIO,
  createStdioRendererIO,
  withColorMode,
  withStdioTerminalNewlines,
} from "@lando/renderer/io";
import { narrationIO } from "@lando/sdk/renderer";

const stream = (isTTY = true, columns = 80) =>
  Object.assign(new Socket(), {
    isTTY,
    columns,
    rows: 24,
    clearLine: () => true,
    clearScreenDown: () => true,
    cursorTo: () => true,
    moveCursor: () => true,
    getWindowSize: (): [number, number] => [80, 24],
    getColorDepth: () => 1,
    hasColors: () => false,
  });

/** A pipe reports no terminal width. */
const pipe = () => Object.assign(stream(false), { columns: undefined });

test.each([
  [{}, "auto"],
  [{ NO_COLOR: "" }, "auto"],
  [{ NO_COLOR: "1" }, "never"],
  [{ NO_COLOR: "0" }, "never"],
  [{ TERM: "dumb" }, "never"],
  [{ TERM: "dumb", FORCE_COLOR: "1" }, "never"],
  [{ FORCE_COLOR: "1", NO_COLOR: "0" }, "never"],
  [{ CLICOLOR_FORCE: "1", NO_COLOR: "1" }, "never"],
  [{ CLICOLOR_FORCE: "" }, "auto"],
  [{ CLICOLOR_FORCE: "1" }, "always"],
  [{ CLICOLOR_FORCE: "0" }, "auto"],
  [{ CLICOLOR_FORCE: "false" }, "auto"],
  [{ FORCE_COLOR: "0", CLICOLOR_FORCE: "1" }, "always"],
  [{ FORCE_COLOR: "1", CLICOLOR_FORCE: "false" }, "always"],
  [{ FORCE_COLOR: "false" }, "auto"],
  [{ FORCE_COLOR: "" }, "auto"],
  [{ FORCE_COLOR: "0" }, "auto"],
  [{ FORCE_COLOR: "1" }, "always"],
  [{ LANDO_COLOR: "always", NO_COLOR: "1" }, "always"],
  [{ LANDO_COLOR: "never", FORCE_COLOR: "1" }, "never"],
  [{ LANDO_COLOR: "auto", FORCE_COLOR: "1" }, "always"],
  [{ LANDO_COLOR: "", NO_COLOR: "1" }, "never"],
  [{ LANDO_COLOR: "sometimes" }, "auto"],
] as const)("resolves the color mode from %j", (env, expected) => {
  // Given
  const stdout = stream();
  const stderr = stream();
  // When
  const io = createStdioRendererIO(stdout, stderr, undefined, { env });
  // Then
  expect(io.colorMode).toBe(expected);
  expect(narrationIO(io).colorMode).toBe(expected);
  expect(withStdioTerminalNewlines(io, false).colorMode).toBe(expected);
  expect(withStdioTerminalNewlines(narrationIO(io), false).colorMode).toBe(expected);
  expect(io.externalOutputStream === undefined).toBe(isDumbTerminal(env));
});

test("an explicit color mode outranks the environment", () => {
  // When
  const io = createStdioRendererIO(stream(), stream(), undefined, {
    env: { NO_COLOR: "1" },
    colorMode: "always",
  });
  // Then
  expect(io.colorMode).toBe("always");
});

test("reconstruction keeps the color facts resolved at construction", () => {
  // Given: a caller-owned environment object that changes after construction
  const env: Record<string, string | undefined> = {
    NO_COLOR: "1",
    TERM: "dumb",
    FORCE_COLOR: "1",
  };
  const io = createStdioRendererIO(stream(), stream(), undefined, { env });
  env.NO_COLOR = undefined;
  env.TERM = "xterm-256color";
  env.FORCE_COLOR = undefined;
  // When
  const rebuilt = withStdioTerminalNewlines(io, false);
  // Then
  expect(rebuilt.colorMode).toBe("never");
  expect(rebuilt.externalOutputStream).toBeUndefined();
});

test.each([
  ["always", "120", 120, 120],
  ["always", "0", undefined, undefined],
  ["always", "wide", undefined, undefined],
  ["always", "5000", 1000, 1000],
  ["always", "99999999999999999999", undefined, undefined],
  ["always", undefined, undefined, undefined],
  ["auto", "120", undefined, undefined],
  ["never", "120", undefined, undefined],
] as const)(
  "a %s pipe with COLUMNS=%p has stdout width %p and stderr width %p",
  (colorMode, columns, out, err) => {
    // Given two pipes that report no terminal width
    const env = columns === undefined ? {} : { COLUMNS: columns };
    // When
    const io = createStdioRendererIO(pipe(), pipe(), undefined, {
      env,
      colorMode,
    });
    // Then
    expect(io.stdoutColumns).toBe(out);
    expect(io.terminalColumns).toBe(err);
  },
);

test("a terminal keeps its own width over COLUMNS", () => {
  // When
  const io = createStdioRendererIO(stream(true, 80), stream(true, 90), undefined, {
    env: { COLUMNS: "120" },
    colorMode: "always",
  });
  // Then
  expect(io.stdoutColumns).toBe(80);
  expect(io.terminalColumns).toBe(90);
});

test("a zero-size terminal reports unknown width and rows, not one column", () => {
  // Given a PTY that has not been sized yet
  const zero = () => Object.assign(stream(true, 0), { rows: 0 });
  // When
  const io = createStdioRendererIO(zero(), zero(), undefined, {
    env: { COLUMNS: "120" },
    colorMode: "always",
  });
  const plain = createStdioRendererIO(zero(), zero(), undefined, { env: {} });
  // Then COLUMNS supplies the width when styled; otherwise width is unknown
  expect(io.stdoutColumns).toBe(120);
  expect(io.terminalColumns).toBe(120);
  expect(io.terminalRows).toBeUndefined();
  expect(plain.stdoutColumns).toBeUndefined();
  expect(plain.terminalRows).toBeUndefined();
});

test("applying a color mode after construction rebuilds native streams", () => {
  // Given
  const io = createStdioRendererIO(pipe(), pipe(), undefined, {
    env: { COLUMNS: "100" },
  });
  // When
  const forced = withColorMode(io, "always");
  // Then
  expect(io.stdoutColumns).toBeUndefined();
  expect(forced.colorMode).toBe("always");
  expect(forced.stdoutColumns).toBe(100);
  expect(withStdioTerminalNewlines(forced, false).colorMode).toBe("always");
});

test("applying a color mode keeps an injected IO's writers", () => {
  // Given
  const io = createBufferedRendererIO({ colorMode: "never" });
  // When
  const forced = withColorMode(io, "always");
  forced.writeStderr("hello");
  // Then
  expect(forced.colorMode).toBe("always");
  expect(io.stderr()).toBe("hello");
});

test("buffered narration retains the explicit color mode", () => {
  // Given
  const io = createBufferedRendererIO({ colorMode: "never" });
  // When
  const narration = narrationIO(io);
  // Then
  expect(narration.colorMode).toBe("never");
});
