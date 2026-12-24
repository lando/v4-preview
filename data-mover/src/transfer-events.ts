import {
  DataTransferProgressEvent,
  type LandoEvent,
  PostDataTransferEvent,
  PreDataTransferEvent,
} from "@lando/sdk/events";
import type { DataEndpoint, DataTransferResult, DataTransferSpec } from "@lando/sdk/schema";
import type { ServiceSelector } from "@lando/sdk/services";
import { Cause, Clock, DateTime, Effect, Exit, Fiber, Option } from "effect";
import { endpointName } from "./transfer-errors.ts";

export interface DataMoverEvents {
  readonly redactText: (text: string) => string;
  readonly publish: (event: LandoEvent) => Effect.Effect<void>;
}

export const appFromEndpoint = (endpoint: DataEndpoint) => {
  switch (endpoint._tag) {
    case "volume":
    case "servicePath":
    case "serviceCmd":
      return endpoint.app;
    default:
      return undefined;
  }
};

/** The provider call target of a service endpoint, including which app of its id it means. */
export const serviceSelector = (
  endpoint: Extract<DataEndpoint, { readonly _tag: "servicePath" | "serviceCmd" }>,
): ServiceSelector => ({
  app: endpoint.app,
  service: endpoint.service,
  ...(endpoint.kind === undefined ? {} : { kind: endpoint.kind }),
});

export const serviceFromEndpoint = (endpoint: DataEndpoint) =>
  endpoint._tag === "servicePath" || endpoint._tag === "serviceCmd" ? endpoint.service : undefined;

export const failureDetail = (cause: Cause.Cause<unknown>): string => {
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (typeof failure === "object" && failure !== null && "_tag" in failure)
    return String((failure as { _tag: string })._tag);
  if (Cause.hasInterrupts(cause)) return "interrupted";
  return "error";
};

type TransferEndpoints = Pick<DataTransferSpec, "from" | "to">;

const endpointNames = (events: DataMoverEvents, spec: TransferEndpoints) => ({
  fromEndpoint: events.redactText(endpointName(spec.from)),
  toEndpoint: events.redactText(endpointName(spec.to)),
});

export const publishTransferred = Effect.fnUntraced(function* (
  events: DataMoverEvents,
  spec: TransferEndpoints,
  result: DataTransferResult,
) {
  yield* events.publish(
    DataTransferProgressEvent.make({
      eventName: "data-transfer-progress",
      ...endpointNames(events, spec),
      transferredBytes: result.sizeBytes ?? 0,
      ...(result.digest === undefined ? {} : { digest: result.digest }),
      timestamp: yield* DateTime.now,
    }),
  );
});

/** How long an interrupted transfer waits for the subscribers of one of its events. */
const INTERRUPTED_SUBSCRIBER_GRACE = "1 second";

type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Publishing records the event at once, then waits for plugin subscribers, which have no deadline.
 * The publication runs in its own fiber so an interruption can't stop it before the event is
 * recorded, and a subscriber that never finishes can't hold the interruption up.
 */
const publishDespiteInterruption = (restore: Restore, publish: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.forkDetach(publish, { startImmediately: true }).pipe(
    Effect.flatMap((fiber) =>
      restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() =>
          Fiber.await(fiber).pipe(
            Effect.timeoutOption(INTERRUPTED_SUBSCRIBER_GRACE),
            Effect.andThen(Effect.sync(() => fiber.interruptUnsafe())),
          ),
        ),
      ),
    ),
  );

/** Publishes one `pre-data-transfer` and one `post-data-transfer` around a transfer, whatever its outcome. */
export const withTransferEvents = <E, R>(
  events: DataMoverEvents,
  spec: TransferEndpoints,
  run: Effect.Effect<DataTransferResult, E, R>,
): Effect.Effect<DataTransferResult, E, R> =>
  Effect.uninterruptibleMask(
    Effect.fnUntraced(function* (restore) {
      const startedAt = yield* Clock.currentTimeMillis;
      const names = endpointNames(events, spec);
      const app = appFromEndpoint(spec.from) ?? appFromEndpoint(spec.to);
      const service = serviceFromEndpoint(spec.from) ?? serviceFromEndpoint(spec.to);
      const pre = PreDataTransferEvent.make({
        eventName: "pre-data-transfer",
        ...names,
        ...(app === undefined ? {} : { app }),
        ...(service === undefined ? {} : { service }),
        timestamp: yield* DateTime.now,
      });
      const exit = yield* publishDespiteInterruption(restore, events.publish(pre)).pipe(
        Effect.andThen(restore(run)),
        Effect.exit,
      );
      const outcome = Exit.isSuccess(exit)
        ? {
            outcome: "success" as const,
            accelerated: exit.value.accelerated,
            ...(exit.value.sizeBytes === undefined ? {} : { sizeBytes: exit.value.sizeBytes }),
            ...(exit.value.digest === undefined ? {} : { digest: exit.value.digest }),
          }
        : {
            outcome: "failure" as const,
            accelerated: false,
            failureDetail: events.redactText(failureDetail(exit.cause)),
          };
      const post = PostDataTransferEvent.make({
        eventName: "post-data-transfer",
        ...names,
        ...outcome,
        durationMs: (yield* Clock.currentTimeMillis) - startedAt,
        timestamp: yield* DateTime.now,
      });
      yield* publishDespiteInterruption(restore, events.publish(post));
      return yield* exit;
    }),
  );
