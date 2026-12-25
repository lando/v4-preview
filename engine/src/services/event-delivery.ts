import type { EventError } from "@lando/sdk/errors";
import type { EventServiceShape, LandoEvent } from "@lando/sdk/services";
import { Context, Effect, Layer, MutableRef, PubSub, Queue, Ref, References, Result, Schema } from "effect";
import { EventSubscriptionSeed, MAX_COMMAND_WARNINGS } from "./command-warnings.ts";
import { DeliverableEventSchema, eventError } from "./event-validation.ts";

export interface EventDeliveryMetricsSnapshot {
  readonly capacity: number;
  /** Number of event deliveries rejected by full subscriber queues. */
  readonly droppedEvents: number;
}

export class EventDeliveryMetrics extends Context.Service<
  EventDeliveryMetrics,
  { readonly snapshot: Effect.Effect<EventDeliveryMetricsSnapshot> }
>()("@lando/engine/EventDeliveryMetrics") {
  static readonly layer = (service: Context.Service.Shape<typeof EventDeliveryMetrics>) =>
    Layer.succeed(this, this.of(service));
}

/** A synchronous tap for consumers that coordinate subscription changes with delivery. */
export const EventCommitObserver = Context.Reference<((event: LandoEvent) => void) | undefined>(
  "@lando/engine/EventCommitObserver",
  { defaultValue: () => undefined },
);

export interface EventDeliveryState {
  readonly subscribers: Set<PubSub.PubSub<LandoEvent>>;
  readonly queueSubscribers: Map<
    Queue.Queue<LandoEvent>,
    { readonly owner: object; readonly threshold: number } | undefined
  >;
  readonly historySubscribers: Map<Queue.Queue<LandoEvent>, MutableRef.MutableRef<number>>;
  readonly deliveryQueueCapacity: number;
  readonly history: Ref.Ref<ReadonlyArray<LandoEvent>>;
  readonly historyCap: number;
  readonly droppedEvents: Ref.Ref<number>;
  readonly instrumentation: {
    readonly onPayloadDecode?: () => void;
    readonly onPubSubPublish?: () => void;
  };
}

interface CommitPublicationInput {
  readonly event: LandoEvent;
  readonly safe: LandoEvent;
  readonly hasManifest: boolean;
  /** The event was validated before this call, so validation runs once. */
  readonly validated: boolean;
  readonly observe: ((event: LandoEvent) => void) | undefined;
  /**
   * Refuses the publication before anything is retained or delivered; otherwise names the collector
   * that admitted it, so a subscription seeded by that invocation can reserve room for its warnings.
   */
  readonly admit: (() => { readonly reservedBy?: object } | undefined) | undefined;
}

type CommitPublicationResult =
  | { readonly _tag: "committed"; readonly event: LandoEvent }
  | { readonly _tag: "suppressed" }
  | { readonly _tag: "invalid"; readonly error: EventError };

export const makeEventDelivery = (state: EventDeliveryState) => {
  const trackedSubscribe = Effect.gen(function* () {
    const pubsub = yield* PubSub.dropping<LandoEvent>(state.deliveryQueueCapacity);
    const queue = yield* PubSub.subscribe(pubsub);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        state.subscribers.add(pubsub);
      }),
      () =>
        Effect.sync(() => {
          state.subscribers.delete(pubsub);
        }).pipe(Effect.andThen(PubSub.shutdown(pubsub))),
    );
    return queue;
  });
  const trackedSubscribeQueue = Effect.acquireRelease(
    Effect.gen(function* () {
      const seed = yield* EventSubscriptionSeed;
      const backlog = seed?.events() ?? [];
      const threshold = state.deliveryQueueCapacity + backlog.length;
      const reserve = seed?.owner === undefined ? undefined : { owner: seed.owner, threshold };
      const queue = yield* Queue.dropping<LandoEvent>(threshold + (reserve ? MAX_COMMAND_WARNINGS : 0));
      state.queueSubscribers.set(queue, reserve);
      for (const event of backlog) Queue.offerUnsafe(queue, event);
      return queue;
    }).pipe(Effect.provideService(References.PreventSchedulerYield, true)),
    (queue) =>
      Effect.sync(() => {
        state.queueSubscribers.delete(queue);
      }).pipe(Effect.andThen(Queue.shutdown(queue))),
  );
  const subscribeWithHistory: EventServiceShape["subscribeWithHistory"] = (options) =>
    Effect.acquireRelease(
      Queue.dropping<LandoEvent>(options?.capacity ?? state.deliveryQueueCapacity).pipe(
        Effect.flatMap((queue) =>
          Effect.sync(() => {
            const dropped = MutableRef.make(0);
            state.historySubscribers.set(queue, dropped);
            return {
              history: Ref.getUnsafe(state.history),
              queue,
              dropped: Effect.sync(() => dropped.current),
              stop: Effect.sync(() => {
                state.historySubscribers.delete(queue);
              }),
            };
          }),
        ),
      ),
      (subscription) => subscription.stop.pipe(Effect.andThen(Queue.shutdown(subscription.queue))),
    );

  /**
   * Admits, retains, and delivers one publication in a single synchronous step: once the admission
   * accepts it, the history entry and every offer happen before any other fiber can run. Observers
   * and manifest dispatch belong to the caller and follow it.
   */
  const commitPublicationSync = (input: CommitPublicationInput): CommitPublicationResult => {
    const admitted = input.admit?.();
    if (input.admit !== undefined && admitted === undefined) return { _tag: "suppressed" };
    const hasDelivery =
      input.hasManifest ||
      state.subscribers.size > 0 ||
      state.queueSubscribers.size > 0 ||
      state.historySubscribers.size > 0;
    if (hasDelivery && !input.validated) {
      state.instrumentation.onPayloadDecode?.();
      const decoded = Schema.decodeUnknownResult(DeliverableEventSchema)(input.event, {
        onExcessProperty: "error",
      });
      if (Result.isFailure(decoded))
        return {
          _tag: "invalid",
          error: eventError(
            input.event._tag,
            `Event failed schema validation: ${input.event._tag}`,
            decoded.failure,
          ),
        };
    }
    const { safe } = input;
    if (state.historyCap > 0) {
      const retained = Ref.getUnsafe(state.history);
      MutableRef.set(
        state.history.ref,
        Object.freeze([...retained.slice(Math.max(0, retained.length - state.historyCap + 1)), safe]),
      );
    }
    if (!hasDelivery) {
      input.observe?.(safe);
      return { _tag: "committed", event: safe };
    }
    state.instrumentation.onPubSubPublish?.();
    let rejectedDeliveries = 0;
    for (const pubsub of state.subscribers) {
      if (!PubSub.publishUnsafe(pubsub, safe)) rejectedDeliveries += 1;
    }
    for (const [queue, reserve] of state.queueSubscribers) {
      const reserved =
        reserve !== undefined &&
        reserve.owner !== admitted?.reservedBy &&
        Queue.sizeUnsafe(queue) >= reserve.threshold;
      if (reserved || !Queue.offerUnsafe(queue, safe)) rejectedDeliveries += 1;
    }
    for (const [queue, dropped] of state.historySubscribers) {
      if (!Queue.offerUnsafe(queue, safe)) {
        MutableRef.set(dropped, dropped.current + 1);
        rejectedDeliveries += 1;
      }
    }
    MutableRef.set(state.droppedEvents.ref, Ref.getUnsafe(state.droppedEvents) + rejectedDeliveries);
    input.observe?.(safe);
    return { _tag: "committed", event: safe };
  };

  return { trackedSubscribe, trackedSubscribeQueue, subscribeWithHistory, commitPublicationSync };
};
