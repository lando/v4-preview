import { PostServiceStopEvent, PreServiceStopEvent } from "@lando/sdk/events";
import { type AppRef, type ProviderId, type ServiceName, isIdleRunStatus } from "@lando/sdk/schema";
import type { EventServiceShape, RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

/** Returns whether any of the containers was executing, and so whether this stopped something. */
export const bringDownSelectedServices = Effect.fnUntraced(function* (input: {
  readonly app: AppRef;
  readonly services: ReadonlyArray<ServiceName>;
  readonly rows: ReadonlyArray<ServiceRuntimeInfo>;
  readonly disposition: "remove" | "stop";
  readonly providerId: ProviderId;
  readonly provider: Pick<RuntimeProviderShape, "bringDownObserved">;
  readonly events: Pick<EventServiceShape, "publish">;
  readonly signal: AbortSignal | undefined;
}) {
  const { app, services, rows, disposition, providerId, provider, events, signal } = input;
  let stopped = false;
  for (const name of services.toReversed()) {
    if (signal?.aborted === true) return yield* Effect.interrupt;
    const event = { appRef: app, serviceName: name, providerId };
    yield* events.publish(
      PreServiceStopEvent.make({ ...event, eventName: "pre-service-stop", timestamp: DateTime.nowUnsafe() }),
    );
    for (const row of rows.filter((observed) => observed.service === name)) {
      yield* provider.bringDownObserved(row, disposition);
      stopped ||= !isIdleRunStatus(row.status);
    }
    yield* events.publish(
      PostServiceStopEvent.make({
        ...event,
        eventName: "post-service-stop",
        timestamp: DateTime.nowUnsafe(),
      }),
    );
  }
  if (signal?.aborted === true) return yield* Effect.interrupt;
  return stopped;
});
