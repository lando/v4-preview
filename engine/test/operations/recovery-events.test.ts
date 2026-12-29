import { expect, test } from "bun:test";
import { RedactionService } from "@lando/redaction/service";
import { EventService } from "@lando/sdk/services";
import { Effect, Exit, Layer, Queue } from "effect";
import { withRecoveryEvents } from "../../src/operations/recovery-events.ts";
import * as Events from "../../src/services/event-service.ts";

const eventLayer = Events.layerRuntime.pipe(Layer.provide(RedactionService.layer));

test.each([
  ["checkpoint-create", "pre-checkpoint-create", "post-checkpoint-create"],
  ["checkpoint-restore", "pre-checkpoint-restore", "post-checkpoint-restore"],
] as const)("%s brackets the operation with typed events", async (operation, pre, post) => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      const queue = yield* events.subscribeQueue;
      const body = Effect.gen(function* () {
        const during = yield* Queue.clear(queue);
        return { during, note: "token=private-result" };
      });

      const result = yield* withRecoveryEvents(operation, body);

      return {
        ...result,
        after: yield* Queue.clear(queue),
        outcomes: (yield* events.query(post)).map((event) => event.outcome),
      };
    }).pipe(Effect.scoped, Effect.provide(eventLayer)),
  );

  expect(observed.note).toBe("token=private-result");
  expect(observed.during).toEqual([{ _tag: pre, eventName: pre, timestamp: expect.anything() }]);
  expect(observed.after).toEqual([
    { _tag: post, eventName: post, timestamp: expect.anything(), outcome: "success" },
  ]);
  expect(observed.outcomes).toEqual(["success"]);
});

test("a failed recovery emits a failure outcome without copying the operation error", async () => {
  const error = new Error("restore failed for /private/app: token=private-error");
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      const queue = yield* events.subscribeQueue;

      const exit = yield* Effect.exit(withRecoveryEvents("checkpoint-restore", Effect.fail(error)));

      return { exit, events: yield* Queue.clear(queue) };
    }).pipe(Effect.scoped, Effect.provide(eventLayer)),
  );

  expect(observed.exit).toEqual(Exit.fail(error));
  expect(observed.events).toEqual([
    { _tag: "pre-checkpoint-restore", eventName: "pre-checkpoint-restore", timestamp: expect.anything() },
    {
      _tag: "post-checkpoint-restore",
      eventName: "post-checkpoint-restore",
      timestamp: expect.anything(),
      outcome: "failure",
    },
  ]);
});
