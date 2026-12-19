import { afterEach, describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { CliCommandInitEvent, CliCommandRunEvent, type LandoEvent } from "@lando/sdk/events";
import type { RendererIO } from "@lando/sdk/renderer";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";

import type { LiveRegionControllerOptions } from "../src/opentui/live-region-controller.ts";
import { resetOpenTuiSubstrateAvailabilityForTests } from "../src/opentui/substrate-availability.ts";
import { makeLandoEventConsumer } from "../src/renderer-runtime.ts";
import type { LiveRegionHandle } from "../src/task-tree-substrate-handler.ts";
import {
  block,
  closed,
  completed,
  opened,
  plainLines,
  started,
  timestamp,
  warned,
} from "./quiet-tree-events.ts";

type RegionCall =
  | { readonly kind: "paint"; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "release" }
  | { readonly kind: "erase" };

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

const terminalIO = () => ({
  ...createBufferedRendererIO({ isTTY: true, terminalColumns: 80, terminalRows: 24 }),
  externalOutputStream: process.stdout,
});

/** Runs one `lando start` in a terminal whose live region comes from `createLiveRegion`. */
const runStart = (
  io: RendererIO,
  createLiveRegion: (options: LiveRegionControllerOptions) => Promise<LiveRegionHandle>,
  events: ReadonlyArray<LandoEvent>,
): Promise<void> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bus = yield* EventService;
        const session = [cli(CliCommandInitEvent, "init"), ...events, cli(CliCommandRunEvent, "run")];
        for (const event of session) yield* bus.publish(event);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(makeLandoEventConsumer(io, { createLiveRegion }), LandoEventService.layer),
        ),
      ),
    ),
  );

/** Runs that start with a working live region and records what the region was told to do. */
const paintStart = async (events: ReadonlyArray<LandoEvent>): Promise<ReadonlyArray<RegionCall>> => {
  const calls: RegionCall[] = [];
  const region: LiveRegionHandle = {
    setFooter: (lines) => {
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
  await runStart(terminalIO(), () => Promise.resolve(region), events);
  return calls;
};

const lastPaint = (calls: ReadonlyArray<RegionCall>): ReadonlyArray<string> =>
  calls.findLast((call) => call.kind === "paint")?.lines ?? [];

afterEach(() => {
  resetOpenTuiSubstrateAvailabilityForTests();
});

describe("terminal frame of quiet trees", () => {
  const cachedBuild = block("build-app", "web", [completed("web", "web cached", undefined, "cached")]);
  const apply = block("apply-app", "api", [completed("api", "api (running)")]);

  test("narrates lines without the quiet trees when the live region cannot start", async () => {
    const io = terminalIO();
    // The outer tree is still held when the tree inside it proves worth reading.
    const overlapping = [
      opened("apply-app", "Applying app", ["api"]),
      started("api", "apply-app"),
      ...block("routes-app", "route", [completed("route", "route published")]),
      completed("api", "api (running)"),
      closed("apply-app", 40),
    ];

    await runStart(io, () => Promise.reject(new Error("no native binding")), [
      ...cachedBuild,
      ...overlapping,
    ]);

    expect(io.stderrLines()).toEqual(plainLines(overlapping));
  });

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

    expect(lastPaint(calls)).toEqual(["╭─ app:start", "│ ✓ web cached  1ms", "╰─ done  40ms"]);
    expect(calls.at(-1)).toEqual({ kind: "release" });
  });
});
