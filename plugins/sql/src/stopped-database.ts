import { publicationCleanupFailure } from "@lando/container-runtime/interrupted-publication";
import {
  DATABASE_NEXT_STEP_CONTEXT_KEY,
  annotateFailureContext,
  failureOutcomeFromCause,
  mapFailureCause,
  mergeFailure,
} from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { Cause, DateTime, Effect, Exit, absurd } from "effect";

import type { settleOwnRestore } from "./interrupted-restore.ts";
import type { SqlPublisher } from "./progress.ts";
import type {
  DataReplacement,
  DatabaseState,
  SqlPhysicalRestore,
  SqlRecoveryContext,
} from "./recovery-target.ts";
import { startAfterRestore } from "./restore-data-series.ts";

const quoted = (command: string) => `\`${command}\``;
const START = `Run ${quoted("lando start")} to start it.`;
const RESTORE_DONE = "The restore is finished, so there is nothing to run again.";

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
  /** Set when the swap ended before Lando removed the data it replaced: what became of that old copy. */
  readonly oldCopy?: "removed" | "kept" | undefined;
}): DatabaseNotice | undefined => {
  const { service, state, replacement, restore, oldCopy } = input;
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
        next: "Run `lando start` to finish or discard the restore.",
        replacesRemediation: true,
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
            state: `${service} is stopped and holds the snapshot's data.${
              oldCopy === "kept"
                ? " The old data still takes up disk space until the next `lando start`."
                : ""
            }`,
            next: restore?.kind === "series" ? startAfterRestore(restore.plan) : START,
            ...(oldCopy === undefined ? {} : { replacesRemediation: true as const }),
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
    readonly settle: ReturnType<typeof settleOwnRestore>;
    readonly publish: SqlPublisher;
  }) =>
  <A, E>(body: Effect.Effect<A, E>): Effect.Effect<A, unknown> => {
    const { service, context, restore, settle, publish } = input;
    const { runtime } = context;
    const recover = Effect.fnUntraced(function* (cause: Cause.Cause<E>): Effect.fn.Return<never, unknown> {
      let failure: Cause.Cause<unknown> = cause;
      let state = yield* context.state;
      let oldCopy: "removed" | "kept" | undefined;
      let beforeStart: string | undefined;
      const reached = yield* context.replacement;
      // Settle the data before anything is said about it, or opens it. After the swap this only removes
      // the old copy, which a cancel can leave behind.
      if (reached === "attempted" || (reached === "replaced" && state !== "running")) {
        const settled = yield* Effect.exit(settle);
        if (Exit.isFailure(settled)) {
          const { error } = failureOutcomeFromCause(settled.cause);
          if (error instanceof StateStoreError) beforeStart = publicationCleanupFailure(error).beforeStart;
          if (Cause.hasInterruptsOnly(cause))
            yield* Effect.logWarning("Could not finish the restore.", settled.cause);
          else failure = mergeFailure(cause, settled.cause, "cleanup");
        }
        let outcome = Exit.isSuccess(settled) ? settled.value : undefined;
        if (typeof outcome === "object") {
          beforeStart = outcome.beforeStart;
          outcome = undefined;
        }
        // Nothing left to finish means "unchanged" only when Lando never learned that the swap was done.
        if (outcome !== undefined && !(reached === "replaced" && outcome === "unchanged"))
          context.settleReplacement(outcome);
        if (outcome === "replaced") oldCopy = "removed";
        else if (reached === "replaced" && outcome === undefined) oldCopy = "kept";
      }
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
      const replacement = yield* context.replacement;
      const description = describeState({ service, state, replacement, restore, oldCopy });
      if (description === undefined) return yield* Effect.failCause(failure);
      const notice =
        beforeStart && description.next
          ? { ...description, next: `${beforeStart} ${description.next}` }
          : description;
      // Failed helper cleanup can elect a typed publication error into a defect.
      if (Cause.hasFails(cause) || (beforeStart && failureOutcomeFromCause(cause).kind === "typed"))
        return yield* Effect.failCause(
          mapFailureCause(failure, (error, role) => (role === undefined ? withNotice(error, notice) : error)),
        );
      // A cancel ends with one line of advice, so the next step belongs there, not beside "run it again".
      const cancelled = Cause.hasInterruptsOnly(failure);
      const next = notice.next ?? (replacement === "replaced" ? RESTORE_DONE : undefined);
      yield* DateTime.now.pipe(
        Effect.flatMap((timestamp) =>
          publish(
            MessageInfoEvent.make({
              body: cancelled || notice.next === undefined ? notice.state : `${notice.state} ${notice.next}`,
              timestamp,
            }),
          ),
        ),
        Effect.catch(() => Effect.logWarning("Could not publish the database state notice.")),
      );
      return yield* Effect.failCause(
        cancelled && next !== undefined
          ? annotateFailureContext(failure, { [DATABASE_NEXT_STEP_CONTEXT_KEY]: next })
          : failure,
      );
    });
    return Effect.uninterruptibleMask((interruptible) =>
      interruptible(body).pipe(Effect.catchCause(recover)),
    );
  };
