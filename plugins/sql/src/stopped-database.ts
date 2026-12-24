import { mapFailureCause, mergeFailure } from "@lando/sdk/command-result";
import { MessageInfoEvent } from "@lando/sdk/events";
import { Cause, DateTime, Effect, Exit, absurd } from "effect";

import type { SqlPublisher } from "./progress.ts";
import type {
  DataReplacement,
  DatabaseState,
  ReplacementOutcome,
  SqlPhysicalRestore,
  SqlRecoveryContext,
} from "./recovery-target.ts";
import { startAfterRestore } from "./restore-data-series.ts";

const quoted = (command: string) => `\`${command}\``;
const START = `Run ${quoted("lando start")} to start it.`;

/** What a failure or cancel left behind that its error doesn't show, and what to run about it. */
type DatabaseNotice = {
  readonly state: string;
  readonly next?: string;
  /** The error's own advice, such as retrying or restoring a snapshot, no longer works. */
  readonly replacesRemediation?: true;
};

/** Undefined when this command changed nothing beyond what its error says. */
export const describeState = (input: {
  readonly service: string;
  readonly state: DatabaseState;
  readonly replacement: DataReplacement;
  readonly restore: SqlPhysicalRestore | undefined;
}): DatabaseNotice | undefined => {
  const { service, state, replacement, restore } = input;
  const runs = state === "running" || state === "restarted";
  switch (replacement) {
    case "none":
      switch (state) {
        case "restarted":
          return { state: `${service} is running again. Its data is unchanged.` };
        case "stopped":
          return { state: `${service} is stopped. Lando did not change its data.`, next: START };
        case "running":
        case "still-stopped":
          return undefined;
        default:
          return absurd(state);
      }
    case "earlier":
      switch (state) {
        case "restarted":
          return { state: `${service} is running again.` };
        case "stopped":
          return { state: `${service} is stopped.`, next: START };
        case "running":
        case "still-stopped":
          return undefined;
        default:
          return absurd(state);
      }
    case "attempted":
      return {
        state: `${service} is ${runs ? "running, but" : "stopped, and"} its data may be incomplete.`,
        next: "`lando start` finishes or discards the restore.",
      };
    case "volume-absent":
    case "generation-changed": {
      const absent = replacement === "volume-absent";
      return {
        state: `${service} is ${runs ? "running, but" : "stopped, and"} its volume was ${absent ? "removed" : "replaced by another one"} while Lando was restoring it.`,
        next: absent
          ? "Check what removed it. `lando start` creates an empty database."
          : `Check what replaced it before you use ${service} again.`,
        replacesRemediation: true,
      };
    }
    case "replaced":
      return runs
        ? { state: `${service} is running on the snapshot's data.` }
        : {
            state: `${service} is stopped and holds the snapshot's data.`,
            next: restore?.kind === "series" ? startAfterRestore(restore.plan) : START,
          };
    default:
      return absurd(replacement);
  }
};

const stringField = (error: object, key: "message" | "remediation"): string | undefined => {
  const value: unknown = Reflect.get(error, key);
  return typeof value === "string" ? value : undefined;
};

/** The same failure, tag and fields kept, that also says what state the database is in. */
const withNotice = (error: unknown, { state, next, replacesRemediation }: DatabaseNotice): unknown => {
  if (typeof error !== "object" || error === null) return error;
  const sentence = (text: string) => (text === "" ? "" : `${text.replace(/[.\s]*$/u, ".")} `);
  const remediation = stringField(error, "remediation");
  const field = (value: string) => ({ value, configurable: true, enumerable: true, writable: true });
  const message = `${sentence(stringField(error, "message") ?? "")}${state}`;
  return Object.create(Object.getPrototypeOf(error), {
    ...Object.getOwnPropertyDescriptors(error),
    message: field(remediation === undefined && next !== undefined ? `${message} ${next}` : message),
    ...(remediation === undefined || next === undefined
      ? {}
      : { remediation: field(replacesRemediation === true ? next : `${sentence(remediation)}${next}`) }),
  });
};

/**
 * Runs `body`, which may stop the database. A failure or cancel starts it again while that is safe, and
 * stays the primary failure if the restart fails too. A failure carries the resulting state, so machine
 * output has it. Anything without an error to carry it, such as a cancel, prints it instead.
 */
export const restartOnFailure =
  (input: {
    readonly service: string;
    readonly context: Pick<SqlRecoveryContext, "runtime" | "replacement" | "settleReplacement" | "state">;
    readonly restore: SqlPhysicalRestore | undefined;
    /** Finds out what became of the data when a restore ended before it said so. */
    readonly settle: Effect.Effect<ReplacementOutcome | undefined>;
    readonly publish: SqlPublisher;
  }) =>
  <A, E>(body: Effect.Effect<A, E>): Effect.Effect<A, unknown> => {
    const { service, context, restore, settle, publish } = input;
    const { runtime } = context;
    const recover = Effect.fnUntraced(function* (cause: Cause.Cause<E>): Effect.fn.Return<never, unknown> {
      let failure: Cause.Cause<unknown> = cause;
      // Settle the data before anything is said about it, or opens it.
      if ((yield* context.replacement) === "attempted") {
        const outcome = yield* settle;
        if (outcome !== undefined) context.settleReplacement(outcome);
      }
      let state = yield* context.state;
      if (runtime.kind === "container" && state === "stopped" && (yield* runtime.mayRestart)) {
        const restart = yield* Effect.exit(runtime.resume);
        if (Exit.isSuccess(restart)) state = "restarted";
        else {
          state = yield* context.state;
          // Any other reason beside the interrupt would turn a cancel into a failure.
          if (Cause.hasInterruptsOnly(cause))
            yield* Effect.logWarning(`Could not start ${service} again.`, restart.cause);
          else failure = mergeFailure(cause, restart.cause, "rollback");
        }
      }
      const notice = describeState({ service, state, replacement: yield* context.replacement, restore });
      if (notice === undefined) return yield* Effect.failCause(failure);
      if (Cause.hasFails(cause))
        return yield* Effect.failCause(
          mapFailureCause(failure, (error, role) => (role === undefined ? withNotice(error, notice) : error)),
        );
      yield* DateTime.now.pipe(
        Effect.flatMap((timestamp) =>
          publish(
            MessageInfoEvent.make({
              body: notice.next === undefined ? notice.state : `${notice.state} ${notice.next}`,
              timestamp,
            }),
          ),
        ),
        Effect.catch(() => Effect.logWarning("Could not publish the database state notice.")),
      );
      return yield* Effect.failCause(failure);
    });
    return Effect.uninterruptibleMask((interruptible) =>
      interruptible(body).pipe(Effect.catchCause(recover)),
    );
  };
