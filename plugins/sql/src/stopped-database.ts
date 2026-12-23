import { mapFailureCause, mergeFailure } from "@lando/sdk/command-result";
import { MessageInfoEvent } from "@lando/sdk/events";
import { Cause, DateTime, Effect, Exit, absurd } from "effect";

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

/** What a failure or cancel left behind that its error doesn't show, and what to run about it. */
type DatabaseNotice = { readonly state: string; readonly next?: string };

const finishReplacement = (service: string, restore: SqlPhysicalRestore | undefined): string => {
  if (restore === undefined) return `The next \`lando db:\` command for ${service} finishes replacing it.`;
  const plan = restore.kind === "series" ? restore.plan : undefined;
  const again = `lando db:restore ${restore.source.id} --service ${service}${plan?.desiredSeries.anySeries === true ? " --any-series" : ""}`;
  return plan !== undefined && plan.restoredSeries === undefined
    ? `Run ${quoted(again)}. ${startAfterRestore(plan)}`
    : `Run ${[again, ...(plan?.startCommands ?? ["lando start"])].map(quoted).join(", then ")}.`;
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
    case "attempted":
      return {
        state: `${service} is ${runs ? "running, but" : "stopped, and"} its data may be incomplete.`,
        next: finishReplacement(service, restore),
      };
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
const withNotice = (error: unknown, { state, next }: DatabaseNotice): unknown => {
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
      : { remediation: field(`${sentence(remediation)}${next}`) }),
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
    readonly context: Pick<SqlRecoveryContext, "runtime" | "replacement" | "state">;
    readonly restore: SqlPhysicalRestore | undefined;
    readonly publish: SqlPublisher;
  }) =>
  <A, E>(body: Effect.Effect<A, E>): Effect.Effect<A, unknown> => {
    const { service, context, restore, publish } = input;
    const { runtime } = context;
    const recover = Effect.fnUntraced(function* (cause: Cause.Cause<E>): Effect.fn.Return<never, unknown> {
      let failure: Cause.Cause<unknown> = cause;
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
