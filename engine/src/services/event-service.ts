import {
  type RedactionForProfileOptions,
  RedactionService,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import type { EventError } from "@lando/sdk/errors";
import { LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import type { CommandWarning } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { ConfigService, type EventFor, EventService, type LandoEvent } from "@lando/sdk/services";
import {
  Cause,
  Context,
  type Duration,
  Effect,
  Layer,
  type MutableRef,
  Option,
  PubSub,
  Queue,
  Ref,
  Stream,
} from "effect";
import { CommandWarnings, admitWarning, decodePublishedWarning } from "./command-warnings.ts";
import {
  EventCommitObserver,
  EventDeliveryMetrics,
  type EventDeliveryMetricsSnapshot,
  type EventDeliveryState,
  makeEventDelivery,
} from "./event-delivery.ts";
import { HostExecutionDefaults } from "./host-execution-context.ts";

export {
  EventCommitObserver,
  EventDeliveryMetrics,
  type EventDeliveryMetricsSnapshot,
} from "./event-delivery.ts";

import {
  eventError,
  matchesName,
  matchesSpec,
  readEventName,
  timeoutEventError,
} from "./event-validation.ts";

const DEFAULT_HISTORY_CAP = 64;
/** Room each live subscription has for events its consumer has not taken yet. */
export const DEFAULT_DELIVERY_QUEUE_CAPACITY = 64;
const EMPTY_HISTORY: ReadonlyArray<LandoEvent> = Object.freeze([]);

type EventServiceConfig = EventDeliveryState & {
  readonly redaction: Option.Option<Context.Service.Shape<typeof RedactionService>>;
};

export interface EventServiceInstrumentation {
  readonly onPayloadDecode?: () => void;
  readonly onPubSubPublish?: () => void;
}

export type EventDispatcher = (event: LandoEvent) => Effect.Effect<void, EventError>;
/** Runs in the publishing fiber, including publishers retained by plugin layers. */
export const EventPublicationObserver = Context.Reference<(event: LandoEvent) => Effect.Effect<void>>(
  "@lando/engine/EventPublicationObserver",
  { defaultValue: () => () => Effect.void },
);

const observePublication = (event: LandoEvent): Effect.Effect<void> =>
  EventPublicationObserver.pipe(Effect.flatMap((observe) => observe(event)));

export type EventDispatchRegistration = {
  readonly hasSubscribers: (eventName: string) => boolean;
  readonly dispatch: EventDispatcher;
};

export class EventDispatchControl extends Context.Service<
  EventDispatchControl,
  { readonly install: (registration: EventDispatchRegistration) => Effect.Effect<void> }
>()("@lando/engine/EventDispatchControl") {
  static readonly layer = (service: Context.Service.Shape<typeof EventDispatchControl>) =>
    Layer.succeed(this, this.of(service));
}

/**
 * The subscriber registration of the publishing fiber's app generation. Fibers outside a generation
 * request leave it unset and dispatch through the session registration installed on the service.
 */
export const EventDispatchScope = Context.Reference<EventDispatchRegistration | undefined>(
  "@lando/engine/EventDispatchScope",
  { defaultValue: () => undefined },
);

/**
 * A generation-local dispatch control: subscriber layers built inside one app generation install
 * here instead of replacing the shared service's session registration. Provide `registration`
 * as {@link EventDispatchScope} around requests that run in that generation.
 */
export const makeScopedEventDispatch = (): {
  readonly control: Context.Service.Shape<typeof EventDispatchControl>;
  readonly registration: EventDispatchRegistration;
} => {
  let installed: EventDispatchRegistration = { hasSubscribers: () => false, dispatch: () => Effect.void };
  return {
    control: EventDispatchControl.of({
      install: (next) =>
        Effect.sync(() => {
          installed = next;
        }),
    }),
    registration: {
      hasSubscribers: (eventName) => installed.hasSubscribers(eventName),
      dispatch: (event) => installed.dispatch(event),
    },
  };
};

const HISTORY_REDACTION_PROFILE = "secrets" as const;

// Events are runtime values, so their policy comes from the type side: literal
// discriminants and declared keys survive, free text is redacted. Redaction must
// not rewrite `_tag` or `stream`, or delivery and later serializers cannot
// recover the event schema.
const HISTORY_REDACTION_POLICY = structuralRedaction(LandoEventSchema, "type");

/**
 * Redaction tokens this invocation supplied beyond its environment, such as trace header values.
 * The retained projection masks them, so a token the CLI already knows never reaches a delivery,
 * a replay, or the terminal suffix unmasked.
 */
export const EventRedactionTokens = Context.Reference<ReadonlyArray<string>>(
  "@lando/engine/EventRedactionTokens",
  { defaultValue: () => [] },
);

/** Re-projects a retained event with a redactor, keeping its instant timestamp. */
export const projectRetainedEvent = (redactor: Redactor, event: LandoEvent): LandoEvent => ({
  ...(redactValueWithPolicy(redactor, HISTORY_REDACTION_POLICY, event) as LandoEvent),
  timestamp: event.timestamp,
});

const redactForHistory = Effect.fnUntraced(function* (
  redaction: Option.Option<Context.Service.Shape<typeof RedactionService>>,
  event: LandoEvent,
) {
  const host = yield* HostExecutionDefaults;
  const redactionTokens = yield* EventRedactionTokens;
  const options: RedactionForProfileOptions = {
    sourceEnv: host?.env ?? process.env,
    ...(redactionTokens.length === 0 ? {} : { redactionTokens }),
  };
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile(HISTORY_REDACTION_PROFILE, options)
    : createStandaloneRedactor(HISTORY_REDACTION_PROFILE, options);
  return projectRetainedEvent(redactor, event);
});

const makeEventService = (
  config: EventServiceConfig,
  getDispatch: () => EventDispatchRegistration,
): Context.Service.Shape<typeof EventService> => {
  const { history, historyCap, redaction } = config;
  const { trackedSubscribe, trackedSubscribeQueue, subscribeWithHistory, commitPublicationSync } =
    makeEventDelivery(config);

  const waitForMatch = <A>(
    label: string,
    predicate: (event: LandoEvent) => boolean,
    timeout: Duration.Input | undefined,
  ): Effect.Effect<A, EventError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* trackedSubscribe;
        const awaited = Stream.fromSubscription(queue).pipe(
          Stream.filter(predicate),
          Stream.runHead,
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(eventError(label, `Event stream ended before receiving event: ${label}`)),
              onSome: (event) => Effect.succeed(event as A),
            }),
          ),
        );
        return yield* timeout === undefined
          ? awaited
          : awaited.pipe(
              Effect.timeoutOrElse({
                duration: timeout,
                orElse: () => Effect.fail((() => timeoutEventError(label))()),
              }),
            );
      }),
    );

  const service: Context.Service.Shape<typeof EventService> = EventService.of({
    publish: (event) =>
      readEventName(event).pipe(
        Effect.flatMap((eventName) =>
          Effect.flatMap(EventDispatchScope, (scoped) => {
            const registration = scoped ?? getDispatch();
            const hasManifest = registration.hasSubscribers(eventName);
            const isWarning = eventName === "message.warn";
            // Validate before deduping so malformed repeats still fail. A warning is decoded once,
            // into the event this runtime delivers and the warning it reports; the collector stores
            // the projection a subscription would carry, and its bound measures that projection, so
            // redaction precedes admission. Commit admission, retention, and delivery synchronously
            // so interruption can't spend an undelivered warning.
            const prepared: Effect.Effect<
              { readonly event: LandoEvent; readonly warning?: CommandWarning; readonly safe: LandoEvent },
              EventError
            > = isWarning
              ? Effect.flatMap(decodePublishedWarning(event), (delivered) =>
                  Effect.map(redactForHistory(redaction, delivered.event), (safe) => ({
                    event: delivered.event,
                    warning: delivered.warning,
                    safe,
                  })),
                )
              : Effect.map(redactForHistory(redaction, event), (safe) => ({ event, safe }));
            return prepared.pipe(
              Effect.flatMap(({ event: delivered, warning, safe }) =>
                Effect.gen(function* () {
                  const observe = yield* EventCommitObserver;
                  const collector = yield* CommandWarnings;
                  const committed = commitPublicationSync({
                    event: delivered,
                    safe,
                    hasManifest,
                    validated: isWarning,
                    observe,
                    admit: warning === undefined ? undefined : () => admitWarning(collector, warning, safe),
                  });
                  if (committed._tag === "invalid") return yield* Effect.fail(committed.error);
                  if (committed._tag === "suppressed") return;
                  yield* observePublication(committed.event);
                  if (hasManifest) yield* registration.dispatch(committed.event);
                }),
              ),
              Effect.catchCauseIf(Cause.hasDies, (cause) =>
                Effect.fail(eventError(eventName, `Failed to publish event: ${eventName}`, cause)),
              ),
            );
          }),
        ),
        Effect.asVoid,
      ),
    subscribe: <Name extends string>(name: Name) =>
      Stream.unwrap(
        Effect.map(trackedSubscribe, (queue) =>
          Stream.fromSubscription(queue).pipe(
            Stream.filter((event): event is EventFor<Name> => matchesName(name, event)),
          ),
        ),
      ),
    subscribeQueue: trackedSubscribeQueue,
    subscribeWithHistory,
    waitFor: (name, options) =>
      waitForMatch<EventFor<typeof name>>(
        name,
        (event) => matchesName(name, event) && (options?.filter?.(event as never) ?? true),
        options?.timeout,
      ),
    waitForAny: (specs, options) =>
      waitForMatch("*", (event) => specs.some((spec) => matchesSpec(spec, event)), options?.timeout),
    query: <Name extends string>(name: Name, filter?: (event: EventFor<Name>) => boolean) => {
      if (historyCap <= 0) {
        return Effect.succeed(EMPTY_HISTORY as ReadonlyArray<EventFor<Name>>);
      }
      return Ref.get(history).pipe(
        Effect.flatMap((events) => Effect.forEach(events, (event) => redactForHistory(redaction, event))),
        Effect.map((events) =>
          events.filter(
            (event): event is EventFor<Name> =>
              matchesName(name, event) && (filter?.(event as EventFor<Name>) ?? true),
          ),
        ),
      );
    },
  });

  return service;
};

export const layerWith = (
  historyCap = DEFAULT_HISTORY_CAP,
  instrumentation: EventServiceInstrumentation = {},
  deliveryQueueCapacity = DEFAULT_DELIVERY_QUEUE_CAPACITY,
): Layer.Layer<EventService | EventDispatchControl | EventDeliveryMetrics, never, never> =>
  Layer.unwrap(
    Effect.gen(function* () {
      let registration: EventDispatchRegistration = {
        hasSubscribers: () => false,
        dispatch: () => Effect.void,
      };
      const subscribers = new Set<PubSub.PubSub<LandoEvent>>();
      const queueSubscribers: EventDeliveryState["queueSubscribers"] = new Map();
      const historySubscribers = new Map<Queue.Queue<LandoEvent>, MutableRef.MutableRef<number>>();
      yield* Effect.addFinalizer(() => Effect.forEach(subscribers, PubSub.shutdown, { discard: true }));
      yield* Effect.addFinalizer(() =>
        Effect.forEach(queueSubscribers.keys(), Queue.shutdown, { discard: true }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.forEach(historySubscribers.keys(), Queue.shutdown, { discard: true }),
      );
      const history = yield* Ref.make<ReadonlyArray<LandoEvent>>(EMPTY_HISTORY);
      const droppedEvents = yield* Ref.make(0);
      const redaction = yield* Effect.serviceOption(RedactionService);
      const events = Layer.succeed(
        EventService,
        makeEventService(
          {
            subscribers,
            queueSubscribers,
            historySubscribers,
            deliveryQueueCapacity,
            history,
            historyCap,
            droppedEvents,
            redaction,
            instrumentation,
          },
          () => registration,
        ),
      );
      const control = EventDispatchControl.layer({
        install: (next) =>
          Effect.sync(() => {
            registration = next;
          }),
      });
      const metrics = EventDeliveryMetrics.layer({
        snapshot: Ref.get(droppedEvents).pipe(
          Effect.map(
            (droppedEvents): EventDeliveryMetricsSnapshot => ({
              capacity: deliveryQueueCapacity,
              droppedEvents,
            }),
          ),
        ),
      });
      return Layer.mergeAll(events, control, metrics);
    }),
  );

export const layerRuntimeWithConfig = (
  deliveryQueueCapacity?: number,
): Layer.Layer<EventService | EventDispatchControl | EventDeliveryMetrics, never, ConfigService> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ConfigService;
      const eventConfig = yield* config.get("events");
      return layerWith(
        DEFAULT_HISTORY_CAP,
        {},
        deliveryQueueCapacity ?? eventConfig?.deliveryQueueCapacity ?? DEFAULT_DELIVERY_QUEUE_CAPACITY,
      );
    }),
  );

export const layerRuntime = layerWith();
export const layer: Layer.Layer<EventService, never, never> = layerRuntime;
