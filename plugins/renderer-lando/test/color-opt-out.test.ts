import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { LockWaitEvent, MessageWarnEvent } from "@lando/sdk/events";
import { RENDERER_CAPABILITIES_COLOR } from "@lando/sdk/renderer";
import { DateTime } from "effect";
import { renderLandoLine, renderPlainLine } from "../src/format.ts";
import { capabilitiesForIO } from "../src/renderer-capabilities.ts";
import { makeTaskTreeSubstrateHandler } from "../src/task-tree-substrate-handler.ts";
import { TREE_FIXTURES } from "./frame-fixtures.ts";

const chromaticSGR = new RegExp(
  `${String.fromCharCode(27)}\\[(?:\\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|38;[\\d;]+|48;[\\d;]+)(?:;\\d+)*m`,
  "u",
);

for (const fixture of TREE_FIXTURES) {
  test(`${fixture.id} keeps headless frame layout when host color is disabled`, async () => {
    // Given
    const render = async (noColor: boolean) => {
      const frames: string[] = [];
      const io = createBufferedRendererIO({ isTTY: true, noColor, terminalColumns: 40 });
      const handler = makeTaskTreeSubstrateHandler(
        io,
        {
          setFooter: (lines) => {
            frames.push(lines.join("\n"));
          },
          clearFooter: () => {},
          commitScrollback: () => {},
          rememberScrollback: () => {},
          requestLive: () => {},
          dropLive: () => {},
          enterFullTail: () => {},
          exitFullTail: async () => {},
          dispose: async () => {},
        },
        capabilitiesForIO(io).color,
      );
      try {
        for (const event of fixture.events) await handler.consume(event);
        return frames.join("\n");
      } finally {
        handler.dispose();
      }
    };
    const colored = await render(false);
    // When
    const monochrome = await render(true);
    // Then
    expect(colored).toMatch(chromaticSGR);
    expect(monochrome).not.toMatch(chromaticSGR);
    expect(stripAnsi(monochrome)).toBe(stripAnsi(colored));
  });
}

test("warning notices preserve wrapped text when color is disabled", () => {
  // Given
  const event = MessageWarnEvent.make({
    body: "A warning that wraps across several lines in a narrow terminal.",
    timestamp: DateTime.makeUnsafe("2026-06-18T12:00:00.000Z"),
  });
  const colored = renderLandoLine(event, true, 30, true);
  // When
  const monochrome = renderLandoLine(event, true, 30, false);
  // Then
  expect(colored).toMatch(chromaticSGR);
  expect(monochrome).not.toMatch(chromaticSGR);
  expect(stripAnsi(monochrome ?? "")).toBe(stripAnsi(colored ?? ""));
});

const warning = MessageWarnEvent.make({
  body: "piped warning",
  timestamp: DateTime.makeUnsafe("2026-06-18T12:00:00.000Z"),
});

test("CLICOLOR_FORCE colors a non-TTY stream", () => {
  // Given a piped session with the host color force
  const io = createBufferedRendererIO({ isTTY: false, forceColor: true });
  const color = capabilitiesForIO(io).color;
  // When
  const line = renderLandoLine(warning, io.isTTY === true, io.terminalColumns, color);
  // Then: color-only capabilities, without changing pipe line layout
  expect(capabilitiesForIO(io)).toBe(RENDERER_CAPABILITIES_COLOR);
  expect(color).toBe(true);
  expect(line).toBe(renderPlainLine(warning));
});

test("forced-color non-TTY warn stays a single plain line", () => {
  // Given a piped session with the host color force
  const io = createBufferedRendererIO({ isTTY: false, forceColor: true });
  const color = capabilitiesForIO(io).color;
  // When
  const line = renderLandoLine(warning, io.isTTY === true, io.terminalColumns, color);
  // Then: still one greppable line, not an 80-column notice box
  expect(line).toBe("⚠ piped warning");
  expect(line?.includes("\n")).toBe(false);
});

test("forced-color non-TTY lock-wait notice stays a single plain line", () => {
  // Given the first lock-wait notice on a forced-color pipe
  const wait = LockWaitEvent.make({
    resource: "app alpha",
    subject: "app",
    reminder: false,
    remainingMs: 30_000,
    timestamp: DateTime.makeUnsafe("2026-06-18T12:00:00.000Z"),
  });
  const io = createBufferedRendererIO({ isTTY: false, forceColor: true });
  const color = capabilitiesForIO(io).color;
  // When
  const line = renderLandoLine(wait, io.isTTY === true, io.terminalColumns, color);
  // Then
  expect(line).toBe(renderPlainLine(wait));
  expect(line?.includes("\n")).toBe(false);
});

test("NO_COLOR beats CLICOLOR_FORCE on a non-TTY stream", () => {
  // Given both the opt-out and the force
  const io = createBufferedRendererIO({ isTTY: false, noColor: true, forceColor: true });
  const color = capabilitiesForIO(io).color;
  // When
  const line = renderLandoLine(warning, io.isTTY === true, io.terminalColumns, color);
  // Then
  expect(color).toBe(false);
  expect(line).not.toMatch(chromaticSGR);
});

test("unset CLICOLOR_FORCE on a pipe stays monochrome", () => {
  // Given a pipe with no host color force
  const io = createBufferedRendererIO({ isTTY: false });
  const color = capabilitiesForIO(io).color;
  // When
  const line = renderLandoLine(warning, io.isTTY === true, io.terminalColumns, color);
  // Then
  expect(color).toBe(false);
  expect(line).not.toMatch(chromaticSGR);
});
