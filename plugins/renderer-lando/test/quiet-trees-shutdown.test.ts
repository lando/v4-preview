import { expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { EventService } from "@lando/sdk/services";
import { Clock, Effect, Exit, Fiber, Latch, Layer, Scope } from "effect";

import { makeLandoEventConsumer } from "../src/renderer-runtime.ts";
import { closed, completed, opened, plainLines, started, wrote } from "./quiet-tree-events.ts";

/**
 * A clock that can hold one reading back. Narrating an event starts with a reading, so a held
 * reading is an event the consumer has taken off its queue and not yet narrated.
 */
const makeStallingClock = (base: Clock.Clock) => {
  const stalled = Latch.makeUnsafe(false);
  const released = Latch.makeUnsafe(false);
  const sleeping = Latch.makeUnsafe(false);
  let armed = false;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
    currentTimeNanos: base.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    currentTimeMillis: Effect.suspend(() => {
      if (!armed) return base.currentTimeMillis;
      armed = false;
      stalled.openUnsafe();
      return Effect.andThen(released.await, base.currentTimeMillis);
    }),
    sleep: (duration) => {
      sleeping.openUnsafe();
      return base.sleep(duration);
    },
  };
  return {
    clock,
    /** Holds the next reading until `released` opens. */
    arm: () => {
      armed = true;
    },
    /** Open once a reading is being held. */
    stalled,
    released,
    /** Open once the narration is waiting for a held tree to turn slow. */
    sleeping,
  };
};

test("narrates an event the consumer already took before the events still queued at shutdown", async () => {
  // Given: an older tree that has already written, and a cached build whose lines are held.
  const applyOpened = opened("apply-app", "Applying app", ["api"]);
  const applyStarted = started("api", "apply-app");
  const applyOutput = wrote("api", "pulling layers");
  const marker = wrote("api", "marker");
  const buildOpened = opened("build-app", "Building app", ["web"]);
  const buildStarted = started("web", "build-app");
  const webCached = completed("web", "web cached", undefined, "cached");
  const buildClosed = closed("build-app", 40);
  const buffer = createBufferedRendererIO({ isTTY: false });
  const markerWritten = Latch.makeUnsafe(false);
  const io = {
    ...buffer,
    writeStderr: (chunk: string | Uint8Array) => {
      buffer.writeStderr(chunk);
      if (typeof chunk === "string" && chunk.includes("marker")) markerWritten.openUnsafe();
    },
  };

  const lines = await Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventService;
      const stall = makeStallingClock(yield* Clock.Clock);
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(makeLandoEventConsumer(io), scope).pipe(
        Effect.provideService(Clock.Clock, stall.clock),
      );
      for (const event of [applyOpened, applyStarted, applyOutput, buildOpened, buildStarted, marker]) {
        yield* bus.publish(event);
      }
      // The marker follows the build's events, so once it is written they have been narrated.
      yield* markerWritten.await;
      yield* stall.sleeping.await;

      // When: the consumer has taken the step's result but not narrated it, the tree's end is
      // still queued behind it, and the scope closes before the consumer can go on.
      stall.arm();
      yield* bus.publish(webCached);
      yield* stall.stalled.await;
      yield* bus.publish(buildClosed);
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void), { startImmediately: true });
      yield* stall.released.open;
      yield* Fiber.join(closing);
      return buffer.stderrLines();
    }).pipe(Effect.provide(LandoEventService.layer)),
  );

  // Then: the build settled as a cache hit, as if nothing had been in flight.
  expect(lines).toEqual(plainLines([applyOpened, applyStarted, applyOutput, marker]));
});
