import {
  type ProjectedFailure,
  annotateFailureContext,
  annotateFailureRole,
  mapFailureCause,
} from "@lando/sdk/command-result";
import { EventError } from "@lando/sdk/errors";
import {
  PostCheckpointCreateEvent,
  PostCheckpointRestoreEvent,
  PostWorktreeCreateEvent,
  PostWorktreeDestroyEvent,
  PreCheckpointCreateEvent,
  PreCheckpointRestoreEvent,
  PreWorktreeCreateEvent,
  PreWorktreeDestroyEvent,
} from "@lando/sdk/events";
import { EventService } from "@lando/sdk/services";
import { Cause, DateTime, Effect, Exit } from "effect";

const eventSchemas = {
  "checkpoint-create": { pre: PreCheckpointCreateEvent, post: PostCheckpointCreateEvent },
  "checkpoint-restore": { pre: PreCheckpointRestoreEvent, post: PostCheckpointRestoreEvent },
  "worktree-create": { pre: PreWorktreeCreateEvent, post: PostWorktreeCreateEvent },
  "worktree-destroy": { pre: PreWorktreeDestroyEvent, post: PostWorktreeDestroyEvent },
} as const;

/** Wraps an admitted recovery operation, after confirmation and preflight. */
export const withRecoveryEvents = Effect.fnUntraced(function* <A, E, R>(
  operation: keyof typeof eventSchemas,
  body: Effect.Effect<A, E, R>,
  describeCommit: (result: A) => {
    readonly message: string;
    readonly context: NonNullable<ProjectedFailure["failureContext"]>;
  },
) {
  const events = yield* EventService;
  const { pre, post } = eventSchemas[operation];
  return yield* events.publish(pre.make({ timestamp: yield* DateTime.now })).pipe(
    Effect.andThen(body),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        const event = post.make({
          timestamp: yield* DateTime.now,
          outcome: Exit.isSuccess(exit) ? "success" : "failure",
        });
        const result = yield* Effect.exit(events.publish(event));
        if (Exit.isSuccess(result)) return;
        // A cleanup error would turn an interrupt-only exit into a command failure.
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
        const receipt = Exit.isSuccess(exit) ? describeCommit(exit.value) : undefined;
        const failure = mapFailureCause(
          result.cause,
          (error) =>
            new EventError({
              event: event._tag,
              reason: error.reason,
              cause: error.cause,
              message: receipt === undefined ? error.message : `${receipt.message} ${error.message}`,
              remediation: `Fix the ${event._tag} event handler.`,
            }),
        );
        return yield* Effect.failCause(
          receipt === undefined
            ? annotateFailureRole(failure, "cleanup")
            : annotateFailureContext(failure, receipt.context),
        );
      }),
    ),
  );
});
