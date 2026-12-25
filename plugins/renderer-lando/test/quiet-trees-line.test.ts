import { describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { LandoEvent } from "@lando/sdk/events";
import { EventService, Renderer } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import { makeLandoEventConsumer, makeLandoService } from "../src/renderer-runtime.ts";
import {
  block,
  closed,
  completed,
  ensuringGlobals,
  failed,
  globalsEnsured,
  opened,
  plainLines,
  readiness,
  ready,
  started,
  warned,
  wrote,
} from "./quiet-tree-events.ts";

const narrate = async (events: ReadonlyArray<LandoEvent>): Promise<ReadonlyArray<string>> => {
  const io = createBufferedRendererIO({ isTTY: false });
  await Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventService;
      for (const event of events) yield* bus.publish(event);
    }).pipe(Effect.provide(Layer.provideMerge(makeLandoEventConsumer(io), LandoEventService.layer))),
  );
  return io.stderrLines();
};

describe("line narration of quiet trees", () => {
  test("prints nothing for a build block whose every step was cached", async () => {
    const events = block("build-app", "web", [completed("web", "web cached", undefined, "cached")]);

    expect(await narrate(events)).toEqual([]);
  });

  test("uses the disposition even with reworded or absent summaries", async () => {
    const events = [
      opened("build-app", "Building app", ["web", "api"]),
      started("web", "build-app"),
      completed("web", "Already available", undefined, "cached"),
      started("api", "build-app"),
      completed("api", undefined, undefined, "skipped"),
      closed("build-app", 40),
    ];
    expect(await narrate(events)).toEqual([]);
  });

  test.each(["web cached", "web (skipped)", "web · cached"])(
    "keeps a step that ran with summary %s",
    async (summary) => {
      const events = block("build-app", "web", [completed("web", summary)]);
      expect(await narrate(events)).toEqual(plainLines(events));
    },
  );

  test("keeps a skipped diagnostic with a neutral result visible", async () => {
    const events = block("doctor", "provider", [
      completed("provider", "Provider · skipped", "info", "skipped"),
    ]);
    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("prints the whole build block when one step was built", async () => {
    const events = [
      opened("build-app", "Building app", ["web", "api"]),
      started("web", "build-app"),
      completed("web", "web cached", undefined, "cached"),
      started("api", "build-app"),
      completed("api", "Built api"),
      closed("build-app", 40),
    ];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("prints a block none of whose steps reported", async () => {
    const events = [opened("build-app", "Building app", ["web"]), closed("build-app", 40)];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("keeps one line for the phase that made sure global services were running", async () => {
    const phaseDone = closed("global-services", 769);
    const events = [
      opened("global-services", "Global services app", ["start-traefik"]),
      started("start-traefik", "global-services"),
      ensuringGlobals("ensure-running"),
      ...block("build-global", "traefik", [completed("traefik", "Built traefik")]),
      ...readiness(ready),
      globalsEnsured(),
      completed("start-traefik"),
      phaseDone,
    ];

    expect(await narrate(events)).toEqual(plainLines([phaseDone]));
  });

  test("narrates a phase around the upkeep in full when its own steps reported results", async () => {
    const phase = block("apply-app", "web", [completed("web", "web (running)")]);
    const events = [
      ...phase.slice(0, 2),
      ensuringGlobals("ensure-running"),
      ...readiness(ready),
      globalsEnsured(),
      ...phase.slice(2),
    ];

    expect(await narrate(events)).toEqual(plainLines(phase));
  });

  test("narrates that phase in full when it takes a second", async () => {
    const phase = [
      opened("global-services", "Global services app", ["start-traefik"]),
      started("start-traefik", "global-services"),
      completed("start-traefik"),
      closed("global-services", 1_000),
    ];
    const events = [
      ...phase.slice(0, 2),
      ensuringGlobals("ensure-running"),
      ...readiness(ready),
      globalsEnsured(),
      ...phase.slice(2),
    ];

    expect(await narrate(events)).toEqual(plainLines(phase));
  });

  test.each([
    ["a step fails", readiness([failed("wait-traefik")])],
    [
      "it fails with no failed step",
      [...readiness(ready).slice(0, 3), closed("readiness-global", 40, { outcome: "failure" })],
    ],
    [
      "it counts a failed step",
      [...readiness(ready).slice(0, 3), closed("readiness-global", 40, { failed: 1 })],
    ],
    ["a step warns", readiness([completed("wait-traefik", "traefik (restarting)", "warn")])],
    ["a step writes output", readiness([wrote("wait-traefik", "probe refused"), ...ready])],
    ["it takes a second", readiness(ready, 1_000)],
    ["a warning appears while it is open", readiness([warned("port helper is stale"), ...ready])],
  ])("narrates global upkeep in full when %s", async (_reason, tree) => {
    const events = [ensuringGlobals("ensure-running"), ...tree, globalsEnsured()];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("prints nothing for global upkeep that finished clean and fast", async () => {
    const events = [ensuringGlobals("ensure-running"), ...readiness(ready), globalsEnsured()];

    expect(await narrate(events)).toEqual([]);
  });

  test("narrates a global start the user asked for", async () => {
    const events = [ensuringGlobals("meta:global:start"), ...readiness(ready), globalsEnsured()];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("narrates the trees that follow the upkeep", async () => {
    const apply = block("apply-app", "web", [completed("web", "web (running)")]);
    const events = [ensuringGlobals("ensure-running"), ...readiness(ready), globalsEnsured(), ...apply];

    expect(await narrate(events)).toEqual(plainLines(apply));
  });

  test("narrates what follows an ensure that failed", async () => {
    const apply = block("apply-app", "web", [completed("web", "web (running)")]);
    const events = [
      ensuringGlobals("ensure-running"),
      ...readiness(ready).slice(0, 3),
      closed("readiness-global", 40, { outcome: "failure" }),
      ...apply,
    ];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("narrates the phase around the upkeep before upkeep that wrote output", async () => {
    const events = [
      opened("global-services", "Global services app", ["start-traefik"]),
      started("start-traefik", "global-services"),
      ensuringGlobals("ensure-running"),
      ...readiness([wrote("wait-traefik", "probe refused"), ...ready]),
      globalsEnsured(),
      completed("start-traefik"),
      closed("global-services", 769),
    ];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("writes a step line no open tree owns after the lines it holds", async () => {
    const events = [...block("build-app", "web", []).slice(0, 2), wrote("stray", "late output")];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("shows a tree that never settled when the command ends", async () => {
    const events = [ensuringGlobals("ensure-running"), ...readiness([]).slice(0, 2)];

    expect(await narrate(events)).toEqual(plainLines(events));
  });

  test("writes a held tree once it has been open for a second", async () => {
    const io = createBufferedRendererIO({ isTTY: false });
    const tree = readiness([]).slice(0, 2);

    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventService;
        yield* bus.publish(ensuringGlobals("ensure-running"));
        for (const event of tree) yield* bus.publish(event);
        yield* TestClock.adjust("999 millis");
        const before = io.stderrLines();
        yield* TestClock.adjust("1 millis");
        return { before, after: io.stderrLines() };
      }).pipe(
        Effect.provide(Layer.provideMerge(makeLandoEventConsumer(io), LandoEventService.layer)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(seen).toEqual({ before: [], after: plainLines(tree) });
  });

  test.each([
    ["a payload", (renderer: Renderer["Service"]) => renderer.output.stderr("tool output\n"), "tool output"],
    ["a notice", (renderer: Renderer["Service"]) => renderer.message.warn("heads up"), "⚠ heads up"],
  ])("writes held lines before %s the narration does not own", async (_kind, write, written) => {
    const io = createBufferedRendererIO({ isTTY: false });
    const tree = block("tooling", "exec", []).slice(0, 2);

    const lines = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventService;
        for (const event of tree) yield* bus.publish(event);
        yield* Effect.yieldNow;
        yield* write(yield* Renderer);
        return io.stderrLines();
      }).pipe(
        Effect.provide(
          Layer.merge(makeLandoService(io), makeLandoEventConsumer(io)).pipe(
            Layer.provideMerge(LandoEventService.layer),
          ),
        ),
      ),
    );

    expect(lines).toEqual([...plainLines(tree), written]);
  });
});
