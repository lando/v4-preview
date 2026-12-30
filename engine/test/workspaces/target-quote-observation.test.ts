import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./target-fixture.ts";

test("quote bounds a stalled sibling observation and retains its claim", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const observing = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let stall = false;
      const h = yield* fixture({
        observe: () =>
          stall
            ? Deferred.succeed(observing, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(interrupted, undefined)),
              )
            : undefined,
      });
      const claim = { cpus: 1, memoryBytes: 1024 ** 3 };
      yield* h.target.setBudget(claim);
      yield* h.run({ ...h.create("one"), ...claim });
      stall = true;
      const intent = { ...h.create("two"), ...claim };
      const quote = yield* Effect.forkScoped(h.target.quote({ origin: h.origin, intent }));
      yield* Deferred.await(observing);

      yield* TestClock.adjust("5 seconds");

      const result = yield* TestClock.withLive(Fiber.join(quote).pipe(Effect.timeout("2 seconds")));
      expect(result.candidates).toMatchObject([
        { verdict: "refused", claimed: claim, reclaimable: { cpus: 0, memoryBytes: 0 } },
      ]);
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
