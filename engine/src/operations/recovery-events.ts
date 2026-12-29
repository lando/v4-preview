import {
  PostCheckpointCreateEvent,
  PostCheckpointRestoreEvent,
  PreCheckpointCreateEvent,
  PreCheckpointRestoreEvent,
} from "@lando/sdk/events";
import { EventService } from "@lando/sdk/services";
import { DateTime, Effect, Exit } from "effect";

const eventSchemas = {
  "checkpoint-create": { pre: PreCheckpointCreateEvent, post: PostCheckpointCreateEvent },
  "checkpoint-restore": { pre: PreCheckpointRestoreEvent, post: PostCheckpointRestoreEvent },
} as const;

/** Wraps an admitted recovery operation, after confirmation and preflight. */
export const withRecoveryEvents = Effect.fnUntraced(function* <A, E, R>(
  operation: keyof typeof eventSchemas,
  body: Effect.Effect<A, E, R>,
) {
  const events = yield* EventService;
  const { pre, post } = eventSchemas[operation];
  yield* events.publish(pre.make({ timestamp: yield* DateTime.now })).pipe(Effect.ignore);
  return yield* body.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        yield* events
          .publish(
            post.make({
              timestamp: yield* DateTime.now,
              outcome: Exit.isSuccess(exit) ? "success" : "failure",
            }),
          )
          .pipe(Effect.ignore);
      }),
    ),
  );
});
