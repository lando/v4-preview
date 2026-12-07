import { describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { CliCommandInitEvent, CliCommandRunEvent, type LandoEvent } from "@lando/sdk/events";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";

import type { LiveRegionControllerOptions } from "../src/opentui/live-region-controller.ts";
import { makeLandoEventConsumer } from "../src/renderer-runtime.ts";
import { block, completed, timestamp, warned } from "./quiet-tree-events.ts";

type RegionCall =
  | { readonly kind: "paint"; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "release" }
  | { readonly kind: "erase" };

const ESC = String.fromCharCode(27);
const stripAnsi = (text: string): string => text.replace(new RegExp(`${ESC}\\[[0-9;]*[A-Za-z]`, "g"), "");

const cli = (schema: typeof CliCommandInitEvent | typeof CliCommandRunEvent, phase: "init" | "run") =>
  Schema.decodeUnknownSync(schema)({
    _tag: `cli-app:start-${phase}`,
    commandId: "app:start",
    argv: ["start"],
    args: {},
    flags: {},
    cwd: "/tmp",
    invocationId: "inv-1",
    timestamp,
    ...(phase === "run" ? { exitCode: 0, durationMs: 20 } : {}),
  });

/** Runs one `lando start` in a terminal and records what its live region was told to do. */
const paintStart = async (events: ReadonlyArray<LandoEvent>): Promise<ReadonlyArray<RegionCall>> => {
  const calls: RegionCall[] = [];
  const region = {
    setFooter: (lines: ReadonlyArray<string>) => {
      calls.push(lines.length === 0 ? { kind: "release" } : { kind: "paint", lines: lines.map(stripAnsi) });
    },
    clearFooter: () => {
      calls.push({ kind: "erase" });
    },
    commitScrollback: () => {},
    rememberScrollback: () => {},
    requestLive: () => {},
    dropLive: () => {},
    enterFullTail: () => {},
    exitFullTail: () => Promise.resolve(),
    dispose: () => Promise.resolve(),
  };
  const io = {
    ...createBufferedRendererIO({ isTTY: true, terminalColumns: 80, terminalRows: 24 }),
    externalOutputStream: process.stdout,
  };
  const createLiveRegion = (_options: LiveRegionControllerOptions) => Promise.resolve(region);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bus = yield* EventService;
        const session = [cli(CliCommandInitEvent, "init"), ...events, cli(CliCommandRunEvent, "run")];
        for (const event of session) yield* bus.publish(event);
        yield* Effect.sleep("20 millis");
      }).pipe(
        Effect.provide(
          Layer.provideMerge(makeLandoEventConsumer(io, { createLiveRegion }), LandoEventService.layer),
        ),
      ),
    ),
  );
  return calls;
};

const lastPaint = (calls: ReadonlyArray<RegionCall>): ReadonlyArray<string> =>
  calls.findLast((call) => call.kind === "paint")?.lines ?? [];

describe("terminal frame of quiet trees", () => {
  const cachedBuild = block("build-app", "web", [completed("web", "web cached")]);
  const apply = block("apply-app", "api", [completed("api", "api (running)")]);

  test("leaves only the trees that did something in the frame it releases", async () => {
    const calls = await paintStart([...cachedBuild, ...apply]);

    expect(lastPaint(calls)).toEqual(["╭─ app:start", "│ ✓ api (running)  1ms", "╰─ done  40ms"]);
    expect(calls.at(-1)).toEqual({ kind: "release" });
  });

  test("erases the frame when every tree settled quiet", async () => {
    const calls = await paintStart(cachedBuild);

    expect(lastPaint(calls)).toEqual(["╭─ start"]);
    expect(calls.at(-1)).toEqual({ kind: "erase" });
    expect(calls).not.toContainEqual({ kind: "release" });
  });

  test("keeps a quiet tree in the frame when a warning appeared while it was open", async () => {
    const calls = await paintStart([
      ...cachedBuild.slice(0, 2),
      warned("port helper is stale"),
      ...cachedBuild.slice(2),
    ]);

    expect(lastPaint(calls)).toEqual(["╭─ app:start", "│ ✓ web  cached  1ms", "╰─ done  40ms"]);
    expect(calls.at(-1)).toEqual({ kind: "release" });
  });
});
