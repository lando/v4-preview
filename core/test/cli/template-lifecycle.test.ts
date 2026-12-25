import { expect, test } from "bun:test";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { observeTemplateAcquire } from "../../src/cli/templates/lifecycle";
import { makeTestEventService } from "../../src/testing/test-runtime-events";

test("failed acquisition settles without exposing source details", async () => {
  const events: LandoEvent[] = [];
  const result = await Effect.runPromise(
    observeTemplateAcquire("index", Effect.fail("private fixture detail")).pipe(
      Effect.flip,
      Effect.provideService(EventService, makeTestEventService(events)),
    ),
  );
  expect(result).toBe("private fixture detail");
  expect(events.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
    { _tag: "pre-template-acquire", scope: "template", sourceKind: "index" },
    { _tag: "post-template-acquire", scope: "template", sourceKind: "index", outcome: "failure" },
  ]);
});

test("cancellation settles an observed acquisition while pre-publication is still pending", async () => {
  const events: LandoEvent[] = [];
  let loaderStarted = false;
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const observed = yield* Deferred.make<void>();
      const service = makeTestEventService(events);
      const fiber = yield* Effect.forkChild(
        observeTemplateAcquire(
          "git",
          Effect.sync(() => {
            loaderStarted = true;
          }),
        ).pipe(
          Effect.provideService(EventService, {
            ...service,
            publish: (event) =>
              service
                .publish(event)
                .pipe(
                  Effect.andThen(
                    event._tag === "pre-template-acquire"
                      ? Deferred.succeed(observed, undefined).pipe(Effect.andThen(Effect.never))
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      yield* Deferred.await(observed);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.timeout("2 seconds")),
  );

  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(loaderStarted).toBe(false);
  expect(events.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
    { _tag: "pre-template-acquire", scope: "template", sourceKind: "git" },
    { _tag: "post-template-acquire", scope: "template", sourceKind: "git", outcome: "interrupted" },
  ]);
});
