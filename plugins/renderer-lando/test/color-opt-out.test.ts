import { expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { LockWaitEvent, MessageInfoEvent, MessageWarnEvent } from "@lando/sdk/events";
import { EventService, Renderer } from "@lando/sdk/services";
import { DateTime, Effect, Layer } from "effect";
import { renderLandoLine } from "../src/format.ts";
import { capabilitiesForIO } from "../src/renderer-capabilities.ts";
import { makeLandoEventConsumer, makeLandoService } from "../src/renderer-runtime.ts";
import { QuietTreeLedger } from "../src/task-tree-quiet.ts";
import { makeTaskTreeSubstrateHandler } from "../src/task-tree-substrate-handler.ts";
import { TREE_FIXTURES } from "./frame-fixtures.ts";

const chromaticSGR = new RegExp(
  `${String.fromCharCode(27)}\\[(?:\\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|38;[\\d;]+|48;[\\d;]+)(?:;\\d+)*m`,
  "u",
);

for (const fixture of TREE_FIXTURES) {
  test(`${fixture.id} keeps headless frame layout when host color is disabled`, async () => {
    // Given
    const render = async (colorMode: "auto" | "never") => {
      const frames: string[] = [];
      const io = createBufferedRendererIO({ isTTY: true, colorMode, terminalColumns: 40 });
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
        { color: capabilitiesForIO(io).color, ledger: new QuietTreeLedger() },
      );
      try {
        for (const event of fixture.events) await handler.consume(event);
        return frames.join("\n");
      } finally {
        handler.dispose();
      }
    };
    const colored = await render("auto");
    // When
    const monochrome = await render("never");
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

test.each([
  { colorMode: "always", decorated: true },
  { colorMode: "auto", decorated: false },
  { colorMode: "never", decorated: false },
] as const)("renders pipe notices under color mode %j", async ({ colorMode, decorated }) => {
  const io = createBufferedRendererIO({ isTTY: false, colorMode });
  const timestamp = DateTime.makeUnsafe("2026-06-18T12:00:00.000Z");
  const layer = Layer.merge(makeLandoService(io), makeLandoEventConsumer(io)).pipe(
    Layer.provideMerge(LandoEventService.layer),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const renderer = yield* Renderer;
      const events = yield* EventService;
      yield* renderer.message.warn("direct warning");
      yield* events.publish(MessageInfoEvent.make({ body: "event info", timestamp }));
      yield* events.publish(MessageWarnEvent.make({ body: "event warning", timestamp }));
      yield* events.publish(
        LockWaitEvent.make({
          resource: "app alpha",
          subject: "app",
          reminder: false,
          remainingMs: 30_000,
          timestamp,
        }),
      );
    }).pipe(Effect.provide(layer)),
  );
  const output = io.stderr();
  const plain = stripAnsi(output);
  expect(output.match(chromaticSGR) !== null).toBe(decorated);
  expect(plain.split("╭─ ").length - 1).toBe(decorated ? 4 : 0);
  for (const text of ["direct warning", "event info", "event warning", "app alpha"])
    expect(plain).toContain(text);
});
