/**
 * One earliest-deadline timer for a live output sink.
 *
 * A sink reports the earliest hold deadline across its channels; this module
 * keeps at most one sleeping fiber per sink and replaces it when an earlier
 * deadline appears. Every schedule call runs under the sink's semaphore, so
 * channel state, timer ownership, and the finished flag change atomically.
 * The fiber sleeps on Effect's `Clock` (so `TestClock` drives it), wakes under
 * the same semaphore, and asks the sink to expire due holds. Callers interrupt
 * a superseded fiber only after releasing the semaphore, and `close` owns the
 * timer scope so no fiber survives `finish`. A failed expiry tick does not
 * leave the hold timerless or spin on its past deadline: the timer retries
 * after one retry window.
 */
import { Cause, Clock, Duration, Effect, Exit, Fiber, Scope } from "effect";
import type { LineStreamTimeBound } from "./line-hold.ts";

/**
 * The caller-owned clock snapshot every live sink shares: captured lazily
 * so a `TestClock` provided at run time drives both the hold deadlines
 * and the timer sleep. Callers refresh it under their semaphore before
 * touching channel state; `now` and `timeBound` read the snapshot.
 */
export const makeLiveHoldClock = (): {
  readonly refreshNow: Effect.Effect<void>;
  readonly now: () => number;
  readonly timeBound: (maxHeldMillis: number) => LineStreamTimeBound;
} => {
  let clock: { readonly currentTimeMillisUnsafe: () => number } | undefined;
  let nowMs = 0;
  return {
    refreshNow: Effect.gen(function* () {
      if (clock === undefined) clock = yield* Clock.clockWith(Effect.succeed);
      nowMs = clock.currentTimeMillisUnsafe();
    }),
    now: () => nowMs,
    timeBound: (maxHeldMillis) => ({ maxHeldMillis, now: () => nowMs }),
  };
};

interface LiveHoldTimer {
  /** Call under the sink semaphore; returns a superseded timer to interrupt after release. */
  readonly schedule: () => Effect.Effect<Fiber.Fiber<void> | undefined>;
  readonly interrupt: (fiber: Fiber.Fiber<void> | undefined) => Effect.Effect<void>;
  /** Idempotent; closes the owned timer scope. */
  readonly close: () => Effect.Effect<void>;
}

interface LiveHoldTimerOptions {
  readonly lock: {
    readonly withPermits: (permits: number) => (body: Effect.Effect<void>) => Effect.Effect<void>;
  };
  readonly scope: Scope.Closeable;
  /** Refreshes the caller's clock snapshot; the sink's `now` closure reads it. */
  readonly refreshNow: Effect.Effect<void>;
  readonly now: () => number;
  readonly deadline: () => number | undefined;
  /** Runs under the semaphore with the clock refreshed. */
  readonly expire: Effect.Effect<void>;
  readonly isFinished: () => boolean;
  /** Wait before retrying a failed expiry tick. Defaults to 500 ms. */
  readonly retryDelayMillis?: number;
}

export const makeLiveHoldTimer = (options: LiveHoldTimerOptions): LiveHoldTimer => {
  let timer: { readonly deadline: number; readonly fiber: Fiber.Fiber<void> } | undefined;
  let closed = false;
  // After a failed tick, the earliest the same past deadline may retry.
  let retryAt: number | undefined;

  const effectiveDeadline = (): number | undefined => {
    const deadline = options.deadline();
    if (deadline === undefined) {
      retryAt = undefined;
      return undefined;
    }
    if (retryAt !== undefined && deadline <= retryAt) return retryAt;
    retryAt = undefined;
    return deadline;
  };

  const interrupt = (fiber: Fiber.Fiber<void> | undefined) =>
    fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid);

  const schedule: () => Effect.Effect<Fiber.Fiber<void> | undefined> = Effect.fnUntraced(function* () {
    const deadline = effectiveDeadline();
    if (closed || options.isFinished() || deadline === undefined) {
      const stale = timer?.fiber;
      timer = undefined;
      return stale;
    }
    if (timer !== undefined && timer.deadline === deadline) return undefined;
    const stale = timer?.fiber;
    const fiber = yield* Effect.forkIn(
      Effect.suspend(() => tick(deadline)),
      options.scope,
    );
    timer = { deadline, fiber };
    return stale;
  });

  const tick: (deadline: number) => Effect.Effect<void> = Effect.fnUntraced(function* (deadline: number) {
    yield* options.refreshNow;
    const wait = deadline - options.now();
    if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
    let stale: Fiber.Fiber<void> | undefined;
    yield* options.lock.withPermits(1)(
      Effect.gen(function* () {
        if (timer?.deadline !== deadline) return;
        timer = undefined;
        if (options.isFinished()) return;
        yield* options.refreshNow;
        const exit = yield* Effect.exit(options.expire);
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
        if (Exit.isFailure(exit)) {
          yield* options.refreshNow;
          retryAt = options.now() + (options.retryDelayMillis ?? 500);
        }
        stale = yield* schedule();
      }),
    );
    yield* interrupt(stale);
  });

  return {
    schedule,
    interrupt,
    close: () => {
      if (closed) return Effect.void;
      closed = true;
      return Scope.close(options.scope, Exit.void);
    },
  };
};
