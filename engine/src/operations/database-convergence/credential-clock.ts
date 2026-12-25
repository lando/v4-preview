import { Clock, Duration, Effect, Exit, Queue } from "effect";

/**
 * One activation attempt's timing.
 *
 * Before the answer, the family budget starts at the attempt and bounds everything that is not a
 * database conversation: catalog provenance, secret resolution, storage opens, and an inconclusive
 * batched probe. Time inside a database client call does not consume it, because a call may outlast
 * the budget before it can be classified. The readiness-supervisor figure is the hard ceiling for
 * that wait and is never extended, so an unclassified call that reaches it is cancelled.
 *
 * The first non-startup database answer starts the family budget over at that instant, once, before
 * any write may follow: from then on the budget runs from the answer, the ceiling no longer applies,
 * and even a write in flight expires as that budget does. An attempt that never got an answer
 * charges nothing.
 */
export interface CredentialClock {
  /** The family budget this attempt may consume, measured from its answer once one arrives. */
  readonly budgetMs: number;
  /** The ceiling a still-starting server may consume before the attempt gives up. */
  readonly startupBudgetMs: number;
  /** Runs one database client call; before the first answer its duration is not charged. */
  around<A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  /** Record the first non-startup database answer, whose instant restarts the family budget. */
  readonly answered: Effect.Effect<void>;
  /** The first non-startup answer's instant, if one has arrived. */
  readonly answeredAt: () => number | undefined;
  /** Raised once the server has only said it is still starting, up to the readiness figure. */
  readonly allowStartupWait: Effect.Effect<void>;
  /** Completes when the attempt's current deadline passes. */
  readonly expiry: Effect.Effect<void>;
  /** Family time this attempt spent after its answer; zero when nothing ever answered. */
  readonly chargedMs: Effect.Effect<number>;
}

export const makeCredentialClock = Effect.fnUntraced(function* (input: {
  readonly budgetMs: number;
  readonly startupBudgetMs: number;
}) {
  const opened = yield* Clock.currentTimeMillis;
  // Both bounds are fixed instants; the answer adds its own and never moves these.
  const familyDeadline = opened + input.budgetMs;
  const ceiling = opened + input.startupBudgetMs;
  let answerDeadline: number | undefined;
  let armed = false;
  let inFlight = false;
  let answeredAt: number | undefined;
  // Every deadline change and every call edge offers here, so a sleep already committed to a later
  // instant ends at once instead of outliving the deadline that replaced it. One waiting offer is
  // enough because each one only asks `expiry` to read the state again, and a full queue keeps the
  // newest so a burst of edges cannot starve the sleep it must interrupt.
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);

  /** When the attempt must give up: the answer's budget once it has one, otherwise its ceiling. */
  const target = () =>
    answerDeadline ?? (inFlight || armed ? Math.max(familyDeadline, ceiling) : familyDeadline);

  const answered = Effect.uninterruptible(
    Effect.gen(function* () {
      if (answeredAt !== undefined) return;
      answeredAt = yield* Clock.currentTimeMillis;
      answerDeadline = answeredAt + input.budgetMs;
      yield* signal;
    }),
  );

  const allowStartupWait = Effect.uninterruptible(
    Effect.gen(function* () {
      if (answeredAt !== undefined || armed) return;
      armed = true;
      yield* signal;
    }),
  );

  const expiry = Effect.gen(function* () {
    while (true) {
      const at = target();
      const now = yield* Clock.currentTimeMillis;
      if (now >= at) return;
      yield* Effect.raceFirst(Effect.sleep(Duration.millis(at - now)), Queue.take(wake).pipe(Effect.asVoid));
    }
  });

  const around = <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // After the answer the budget runs from it, so call time is charged like any other.
        if (answeredAt !== undefined) return yield* restore(call);
        inFlight = true;
        yield* signal;
        const exit = yield* Effect.exit(restore(call));
        inFlight = false;
        yield* signal;
        return yield* Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause);
      }),
    );

  const chargedMs = Effect.gen(function* () {
    const at = answeredAt;
    if (at === undefined) return 0;
    return Math.max(0, (yield* Clock.currentTimeMillis) - at);
  });

  return {
    budgetMs: input.budgetMs,
    startupBudgetMs: input.startupBudgetMs,
    around,
    answered,
    answeredAt: () => answeredAt,
    allowStartupWait,
    expiry,
    chargedMs,
  } satisfies CredentialClock;
});
