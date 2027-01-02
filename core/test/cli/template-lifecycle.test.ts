import { expect, test } from "bun:test";
import { EventError } from "@lando/sdk/errors";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { observeTemplateAcquire, observeTemplateRun } from "../../src/cli/templates/lifecycle";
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

test.each(["acquire", "run"] as const)(
  "cancellation settles template %s while pre-publication is pending",
  async (phase) => {
    const observe = phase === "acquire" ? observeTemplateAcquire : observeTemplateRun;
    const events: LandoEvent[] = [];
    let operationStarted = false;
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const observed = yield* Deferred.make<void>();
        const service = makeTestEventService(events);
        const fiber = yield* Effect.forkChild(
          observe(
            "git",
            Effect.sync(() => {
              operationStarted = true;
            }),
          ).pipe(
            Effect.provideService(EventService, {
              ...service,
              publish: (event) =>
                service
                  .publish(event)
                  .pipe(
                    Effect.andThen(
                      event._tag === `pre-template-${phase}`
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
    expect(operationStarted).toBe(false);
    expect(events.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
      { _tag: `pre-template-${phase}`, scope: "template", sourceKind: "git" },
      { _tag: `post-template-${phase}`, scope: "template", sourceKind: "git", outcome: "interrupted" },
    ]);
  },
);

test("a post-acquire subscriber can block continuation after successful acquisition", async () => {
  const events: LandoEvent[] = [];
  const service = makeTestEventService(events);
  const blocked = new EventError({
    event: "post-template-acquire",
    message: "Fixture subscriber stopped acquisition.",
    remediation: "Retry without the fixture subscriber.",
  });
  const result = await Effect.runPromise(
    observeTemplateAcquire("local", Effect.succeed("loaded")).pipe(
      Effect.flip,
      Effect.provideService(EventService, {
        ...service,
        publish: (event) =>
          service
            .publish(event)
            .pipe(
              Effect.andThen(event._tag === "post-template-acquire" ? Effect.fail(blocked) : Effect.void),
            ),
      }),
    ),
  );
  expect(result).toBe(blocked);
  expect(events.at(-1)).toMatchObject({ _tag: "post-template-acquire", outcome: "success" });
});

test("a pre-acquire veto skips loading and survives a failing settlement", async () => {
  const events: LandoEvent[] = [];
  const service = makeTestEventService(events);
  let loaded = false;
  const result = await Effect.runPromise(
    observeTemplateAcquire(
      "index",
      Effect.sync(() => {
        loaded = true;
      }),
    ).pipe(
      Effect.flip,
      Effect.provideService(EventService, {
        ...service,
        publish: (event) =>
          service.publish(event).pipe(
            Effect.andThen(
              Effect.fail(
                new EventError({
                  event: event._tag,
                  message: "Fixture subscriber failed.",
                  remediation: "Inspect the fixture subscriber.",
                }),
              ),
            ),
          ),
      }),
    ),
  );
  expect(loaded).toBe(false);
  expect(result).toMatchObject({ _tag: "EventError", event: "pre-template-acquire" });
  expect(events.at(-1)).toMatchObject({ _tag: "post-template-acquire", outcome: "failure" });
});

test.each(["acquire", "run"] as const)("template %s needs no event service", async (phase) => {
  const observe = phase === "acquire" ? observeTemplateAcquire : observeTemplateRun;
  expect(await Effect.runPromise(observe("local", Effect.succeed("completed")))).toBe("completed");
});
