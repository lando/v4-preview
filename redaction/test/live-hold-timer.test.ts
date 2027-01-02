import { expect, test } from "bun:test";
import { Effect, Scope, Semaphore } from "effect";
import { TestClock } from "effect/testing";
import { makeLiveHoldClock, makeLiveHoldTimer } from "../src/live-hold-timer.ts";

test("a failed expiry tick retries after one window instead of spinning or dying", async () => {
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const lock = Semaphore.makeUnsafe(1);
      const scope = yield* Scope.make("sequential");
      const { refreshNow, now } = makeLiveHoldClock();
      yield* refreshNow;
      let deadline: number | undefined = now() + 500;
      let attempts = 0;
      const timer = makeLiveHoldTimer({
        lock,
        scope,
        refreshNow,
        now,
        deadline: () => deadline,
        expire: Effect.suspend(() => {
          attempts += 1;
          if (attempts === 1) return Effect.die(new Error("delivery refused"));
          deadline = undefined;
          return Effect.void;
        }),
        isFinished: () => false,
      });
      yield* lock.withPermits(1)(timer.schedule());
      yield* TestClock.adjust(500);
      yield* Effect.yieldNow;
      const afterFailure = attempts;
      yield* TestClock.adjust(499);
      yield* Effect.yieldNow;
      const beforeRetry = attempts;
      yield* TestClock.adjust(1);
      yield* Effect.yieldNow;
      yield* timer.close();
      return { afterFailure, beforeRetry, attempts };
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(outcome).toEqual({ afterFailure: 1, beforeRetry: 1, attempts: 2 });
});

test("the shared lazy clock reads the provided clock after a refresh", async () => {
  const readings = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = makeLiveHoldClock();
      yield* clock.refreshNow;
      const first = clock.now();
      yield* TestClock.adjust(250);
      const stale = clock.now();
      yield* clock.refreshNow;
      return { first, stale, refreshed: clock.now(), bound: clock.timeBound(500).maxHeldMillis };
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(readings.stale).toBe(readings.first);
  expect(readings.refreshed - readings.first).toBe(250);
  expect(readings.bound).toBe(500);
});
