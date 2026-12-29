import { expect, test } from "bun:test";
import { RedactionService } from "@lando/redaction/service";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { EventError } from "@lando/sdk/errors";
import { EventService } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Queue } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withRecoveryEvents } from "../../src/operations/recovery-events.ts";
import * as Events from "../../src/services/event-service.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { storeA, storeB } from "./checkpoint-plan-fixture.ts";

const eventLayer = Events.layerRuntime.pipe(Layer.provide(RedactionService.layer));
const completed = () => ({ message: "Done.", context: {} });

const retry = "Retry the operation.";
const subscriberCause = new Error("Subscriber timed out.");
const rejectPublication = async <A, E>(event: string, operation: Effect.Effect<A, E>) => {
  const error = new EventError({
    event,
    message: "Subscriber failed.",
    remediation: retry,
    reason: "timeout",
    cause: subscriberCause,
  });
  const result = await Effect.runPromiseExit(
    operation.pipe(
      Effect.provideService(Events.EventDispatchScope, {
        hasSubscribers: (name) => name === event,
        dispatch: () => Effect.fail(error),
      }),
    ),
  );
  if (Exit.isSuccess(result)) throw new Error(`The ${event} failure was ignored.`);
  return result.cause;
};

test.each(["create", "restore"] as const)(
  "a pre-checkpoint-%s veto prevents suspension and capture",
  (verb) =>
    withApp(async ({ capture, provide, list, faults }) => {
      const checkpoint = await capture();
      faults.denySuspend = true;
      const event = `pre-checkpoint-${verb}`;
      const operation = Effect.gen(function* () {
        yield* verb === "create" ? createAppCheckpoint() : restoreAppCheckpoint({ reference: checkpoint.id });
      });

      const cause = await rejectPublication(event, provide(operation));

      expect(failureOutcomeFromCause(cause).error).toMatchObject({ _tag: "EventError", event });
      expect((await list()).checkpoints.map(({ id }) => id)).toEqual([checkpoint.id]);
    }),
);

test("a blocking post-create failure identifies the saved checkpoint without recommending another capture", () =>
  withApp(async ({ provide, list }) => {
    const event = "post-checkpoint-create";
    const cause = await rejectPublication(event, provide(createAppCheckpoint()));

    const [saved] = (await list()).checkpoints;
    if (saved === undefined) throw new Error("The saved checkpoint was lost.");
    expect(failureOutcomeFromCause(cause)).toMatchObject({
      error: {
        _tag: "EventError",
        event,
        reason: "timeout",
        cause: subscriberCause,
        remediation: expect.not.stringContaining(retry),
      },
      failureContext: { checkpointId: saved.id },
    });
  }));

test("a blocking post-restore failure preserves the completed restore and its undo receipt", () =>
  withApp(async ({ provide, capture, list }) => {
    const checkpoint = await capture();
    const event = "post-checkpoint-restore";
    const cause = await rejectPublication(event, provide(restoreAppCheckpoint({ reference: checkpoint.id })));

    const recovery = (await list()).checkpoints.find(
      ({ recoveryReason }) => recoveryReason === "pre-restore",
    );
    if (recovery === undefined) throw new Error("The recovery checkpoint was lost.");
    expect(failureOutcomeFromCause(cause)).toMatchObject({
      error: { _tag: "EventError", event, remediation: expect.not.stringContaining(retry) },
      failureContext: {
        checkpointId: checkpoint.id,
        recoveryCheckpointId: recovery.id,
        restored: [storeA, storeB],
        undoCommand: `lando app:checkpoint:restore ${recovery.id}`,
      },
    });
  }));

test("a failed post event is secondary to an incomplete restore and its recovery evidence", () =>
  withApp(async ({ capture, faults, provide }) => {
    const checkpoint = await capture();
    faults.import = storeB;
    const event = "post-checkpoint-restore";
    const cause = await rejectPublication(event, provide(restoreAppCheckpoint({ reference: checkpoint.id })));

    expect(failureOutcomeFromCause(cause)).toMatchObject({
      error: { _tag: "AppCheckpointRestoreError", reason: "restore-incomplete" },
      failureContext: {
        checkpointId: checkpoint.id,
        recoveryCheckpointId: expect.any(String),
        restored: [storeA],
      },
      additionalErrors: [{ role: "cleanup", error: { _tag: "EventError", event } }],
    });
  }));

test("a failed post event cannot turn restore cancellation into a subscriber error", () =>
  withApp(async ({ capture, faults, provide }) => {
    const checkpoint = await capture();
    faults.interrupt = storeA;
    const cause = await rejectPublication(
      "post-checkpoint-restore",
      provide(restoreAppCheckpoint({ reference: checkpoint.id })),
    );

    expect(Cause.hasInterruptsOnly(cause)).toBe(true);
    expect(failureOutcomeFromCause(cause).failureContext).toMatchObject({
      checkpointId: checkpoint.id,
      restored: [],
    });
  }));

test.each([
  ["checkpoint-create", "pre-checkpoint-create", "post-checkpoint-create"],
  ["checkpoint-restore", "pre-checkpoint-restore", "post-checkpoint-restore"],
  ["worktree-create", "pre-worktree-create", "post-worktree-create"],
  ["worktree-destroy", "pre-worktree-destroy", "post-worktree-destroy"],
] as const)("%s brackets the operation with typed events", async (operation, pre, post) => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      const queue = yield* events.subscribeQueue;
      const body = Effect.gen(function* () {
        const during = yield* Queue.clear(queue);
        return { during, note: "token=private-result" };
      });

      const result = yield* withRecoveryEvents(operation, body, completed);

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

      const exit = yield* Effect.exit(
        withRecoveryEvents("checkpoint-restore", Effect.fail(error), completed),
      );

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
