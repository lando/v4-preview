import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./target-fixture.ts";

test("cancels a stalled runtime probe before the next five-second check observes a stop", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const firstProbe = yield* Deferred.make<void>();
    const cleaning = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const attempts: number[] = [];
    let active = 0;
    const h = yield* fixture({
      observe: () =>
        Effect.gen(function* () {
          if (!(yield* Deferred.isDone(entered))) return { runtime: "running" } as const;
          expect(active).toBe(0);
          active += 1;
          const first = attempts.push(yield* Clock.currentTimeMillis) === 1;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (first) {
                yield* Deferred.succeed(cleaning, undefined);
                yield* Deferred.await(release);
              }
              active -= 1;
            }),
          );
          if (first) {
            yield* Deferred.succeed(firstProbe, undefined);
            return yield* Effect.never;
          }
          return { runtime: "stopped", drained: true } as const;
        }),
    });
    const create = h.create("one");
    yield* h.run(create);
    const exec = yield* Effect.forkScoped(
      Effect.flip(
        h.target.withUse(
          { origin: h.origin, scope: h.scope, workspaceId: create.workspaceId, kind: "exec" },
          () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      ),
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(firstProbe);
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.withLive(Deferred.await(cleaning).pipe(Effect.timeout("1 second"))).pipe(
      Effect.tap(() => Effect.sync(() => expect(attempts).toEqual([5_000]))),
      Effect.ensuring(Deferred.succeed(release, undefined)),
    );

    expect(yield* TestClock.withLive(Fiber.join(exec).pipe(Effect.timeout("1 second")))).toMatchObject({
      _tag: "WorkspaceUseEndedError",
      reason: "app-stopped",
    });
    expect(attempts).toEqual([5_000, 10_000]);
    expect(active).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise));

test.each([
  {
    name: "a consistently six-second provider reports the stop during grace",
    durations: [6_000, 6_000],
    runningAttempt: 0,
    deadline: 16_000,
    starts: [5_000, 10_000],
    error: { _tag: "WorkspaceUseEndedError", reason: "app-stopped" },
  },
  {
    name: "a fast recheck restores the normal cadence and timeout",
    durations: [null, 1_000, 6_000, 6_000],
    runningAttempt: 2,
    deadline: 26_000,
    starts: [5_000, 10_000, 15_000, 20_000],
    error: { _tag: "WorkspaceUseEndedError", reason: "app-stopped" },
  },
  {
    name: "two stalls end the use with uncertainty after grace",
    durations: [null, null],
    runningAttempt: 0,
    deadline: 20_000,
    starts: [5_000, 10_000],
    error: { _tag: "WorkspaceUncertainError", reason: "outcome-unknown" },
  },
] as const)("$name", (scenario) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const starts: number[] = [];
    const closed = yield* Deferred.make<number>();
    let active = 0;
    const h = yield* fixture({
      observe: () =>
        Effect.gen(function* () {
          if (yield* Deferred.isDone(closed)) return { runtime: "unknown" } as const;
          if (!(yield* Deferred.isDone(entered))) return { runtime: "running" } as const;
          expect(active).toBe(0);
          active += 1;
          const duration = scenario.durations[starts.length] ?? null;
          const attempt = starts.push(yield* Clock.currentTimeMillis);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              active -= 1;
            }),
          );
          if (duration === null) return yield* Effect.never;
          yield* Effect.sleep(duration);
          return attempt === scenario.runningAttempt
            ? ({ runtime: "running" } as const)
            : ({ runtime: "stopped", drained: true } as const);
        }),
    });
    const create = h.create("one");
    yield* h.run(create);
    const selection = { origin: h.origin, scope: h.scope, workspaceId: create.workspaceId };
    const exec = yield* Effect.forkScoped(
      Effect.flip(
        h.target.withUse({ ...selection, kind: "exec" }, () =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((time) => Deferred.succeed(closed, time)),
                Effect.asVoid,
              ),
            );
            yield* Deferred.succeed(entered, undefined);
            return yield* Effect.never;
          }),
        ),
      ),
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust(scenario.deadline);

    const outcome = yield* TestClock.withLive(Fiber.join(exec).pipe(Effect.timeout("1 second")));
    expect(outcome).toMatchObject(scenario.error);
    expect(outcome).not.toHaveProperty("context.receipt");
    expect(yield* Deferred.isDone(closed)).toBe(true);
    expect(yield* Deferred.await(closed)).toBe(scenario.deadline);
    expect(starts).toEqual([...scenario.starts]);
    expect(active).toBe(0);
    expect((yield* h.target.status(selection)).workspace?.uses).toEqual({});
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);
