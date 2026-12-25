/**
 * The invocation's event-rendering consumer, kept across terminal handoffs.
 *
 * Lending the terminal to sudo's prompt needs more than a drain: once any task tree has drawn,
 * the live region keeps stdin in raw mode, which would swallow the password. So a handoff seals the
 * current consumer's subscriptions, drains it, and builds a fresh one after the prompt.
 *
 * Nothing is lost or repeated:
 * - Every subscription is seeded with the publications that preceded it: the first generation from
 *   the invocation's warning ledger, a resumed generation from the capture below. The seed and the
 *   registration happen in one synchronous acquisition, so the cut cannot move underneath them.
 * - A seal ends every subscription queue, snapshots the ledger count, and (for a temporary handoff)
 *   starts capturing publications, in one synchronous step. Only after the drain does the
 *   invocation's coverage advance to that snapshot.
 * - Warnings are ordinary events here. A subscription that ignores them ignores its own copy; a
 *   narration consumer renders its copy, and the seeded reserve guarantees its copy arrives.
 *
 * A tree that is still open cannot continue in a new consumer, so that case retires progress for
 * the rest of the run instead. A handoff inside another handoff (or two at once) lends the terminal
 * once: the consumer is rebuilt when the last one gives it back.
 */
import { type CommandWarningsShape, EventSubscriptionSeed } from "@lando/engine/services/command-warnings";
import { projectRetainedEvent } from "@lando/engine/services/event-service";
import type { Redactor } from "@lando/sdk/secrets";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { Context, Effect, Exit, Layer, Queue, References, Scope, Semaphore } from "effect";
import type { CommandProgressSuspension } from "./command-progress.ts";

interface CommandProgressConsumer {
  /** Retire progress for the rest of the run. Idempotent. */
  readonly finish: Effect.Effect<void>;
  readonly suspension: CommandProgressSuspension;
  /** Feed one committed event, synchronously with delivery. */
  readonly observe: (event: LandoEvent) => void;
}

interface NarrationWarnings {
  /** The invocation's warnings, seeded into each narration subscription. */
  readonly collector?: CommandWarningsShape;
  /** Receives how many admitted warnings the consumers have drained. */
  readonly coverage: { value: number };
  /**
   * Re-projects a replayed event with the invocation's registry as it is now, so a token
   * registered after a warning was published is still masked where a consumer paints it.
   */
  readonly redactor: Redactor;
}

export const startCommandProgressConsumer = Effect.fnUntraced(function* (
  layer: Layer.Layer<never, never, EventService>,
  options: NarrationWarnings,
): Effect.fn.Return<CommandProgressConsumer, never, EventService | Scope.Scope> {
  const events = yield* EventService;
  const parent = yield* Effect.scope;
  const invocationContext = yield* Effect.context<never>();
  const lock = yield* Semaphore.make(1);
  const openTrees = new Map<string, number>();
  const subscriptions = new Set<Queue.Queue<unknown, unknown>>();
  const { collector, redactor } = options;
  let captured: LandoEvent[] | undefined;
  let retired = false;
  let lent = 0;
  /** False once the current generation is sealed; a lent-out generation is already drained. */
  let generationOpen = true;

  /**
   * What a new subscription starts with: the ledger before the first build, and the capture after a
   * handoff. Routes without a warning collector still replay the capture, so a prompt never loses
   * an event a later consumer should have seen.
   */
  const seed: EventSubscriptionSeed = {
    ...(collector === undefined ? {} : { owner: collector }),
    events: () =>
      (captured ?? collector?.ledger.eventsBetween(0, collector.ledger.count()) ?? []).map((event) =>
        projectRetainedEvent(redactor, event),
      ),
  };

  // The engine reads the cut and seeds inside this acquisition; the wrapper only remembers the
  // queue so a seal can end it. No yield may separate the cut from the registration.
  const subscribeQueue = Effect.gen(function* () {
    const queue = yield* events.subscribeQueue;
    // Subscriptions are handed out read-only; the queue behind each is also writable.
    const writable: unknown = queue;
    if (Queue.isQueue(writable)) {
      subscriptions.add(writable);
      yield* Effect.addFinalizer(() => Effect.sync(() => subscriptions.delete(writable)));
    }
    return queue;
  }).pipe(Effect.provideService(References.PreventSchedulerYield, true));
  const consumerEvents = EventService.of({ ...events, subscribeQueue });
  const consumerContext = Context.add(
    Context.add(invocationContext, EventService, consumerEvents),
    EventSubscriptionSeed,
    seed,
  );

  const build = Effect.gen(function* () {
    const scope = yield* Scope.fork(parent, "sequential");
    yield* Layer.buildWithScope(layer, scope).pipe(Effect.setContext(consumerContext));
    return scope;
  });
  let generation = yield* build;

  /**
   * Ends every subscription of the current generation, snapshots the ledger count, and (for a
   * temporary handoff) starts capturing, all before anything drains. Then closes the generation,
   * whose finalizers drain and render what it held, and only then advances the covered count.
   * A generation that a handoff already sealed has drained everything it will ever render, so a
   * later finish keeps that earlier cut instead of claiming the capture nobody replayed.
   */
  const sealAndClose = Effect.fnUntraced(function* (temporary: boolean) {
    if (!generationOpen) return;
    generationOpen = false;
    const cut = yield* Effect.sync(() => {
      const snapshot = collector === undefined ? 0 : collector.ledger.count();
      for (const queue of subscriptions) Queue.endUnsafe(queue);
      if (temporary) captured = [];
      return snapshot;
    });
    yield* Scope.close(generation, Exit.void);
    options.coverage.value = cut;
  });

  const finish = lock.withPermits(1)(
    Effect.suspend(() => {
      if (retired) return Effect.void;
      retired = true;
      return sealAndClose(false);
    }),
  );

  const handOff = lock.withPermits(1)(
    Effect.suspend(() => {
      if (retired) return Effect.succeed(false);
      if (lent === 0 && [...openTrees.values()].some((count) => count > 0)) {
        retired = true;
        return sealAndClose(false).pipe(Effect.as(false));
      }
      lent += 1;
      if (lent > 1) return Effect.succeed(true);
      return sealAndClose(true).pipe(Effect.as(true));
    }),
  );

  const resume = lock.withPermits(1)(
    Effect.gen(function* () {
      lent -= 1;
      if (lent > 0) return;
      if (!retired) {
        generation = yield* build;
        generationOpen = true;
      }
      captured = undefined;
    }),
  );

  const suspend = <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      handOff,
      () => body,
      (didLend) => (didLend ? resume : Effect.void),
    );

  const observe = (event: LandoEvent): void => {
    captured?.push(event);
    if (event._tag === "task.tree.start" || event._tag === "task.tree.complete") {
      const id = Reflect.get(event, "parentId");
      if (typeof id !== "string") return;
      const delta = event._tag === "task.tree.start" ? 1 : -1;
      openTrees.set(id, (openTrees.get(id) ?? 0) + delta);
    }
  };

  return { finish, suspension: { suspend }, observe };
});
