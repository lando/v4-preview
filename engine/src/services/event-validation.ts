import { EventError } from "@lando/sdk/errors";
import { LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import type { EventWaitSpec, LandoEvent } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

export const eventError = (event: string, message: string, cause?: unknown): EventError =>
  new EventError({
    message,
    event,
    ...(cause === undefined ? {} : { cause }),
    remediation: "Fix the failing event handler or emitter, then re-run the operation that publishes it.",
  });

export const timeoutEventError = (event: string): EventError =>
  new EventError({
    message: `Timed out waiting for event: ${event}`,
    event,
    reason: "timeout",
    remediation:
      "Increase the event wait timeout, or fix whatever should emit the expected event before timing out.",
  });

export const DeliverableEventSchema: Schema.Codec<LandoEvent | typeof LandoEventSchema.Encoded> =
  Schema.Union([Schema.toEncoded(LandoEventSchema), Schema.toType(LandoEventSchema)]);

export const readEventName = (event: LandoEvent): Effect.Effect<string, EventError> =>
  Effect.try({
    try: () => event._tag,
    catch: (cause) => eventError("<unknown>", "Event failed schema validation: <unknown>", cause),
  }).pipe(
    Effect.flatMap((eventName) =>
      typeof eventName === "string"
        ? Effect.succeed(eventName)
        : Effect.fail(eventError("<unknown>", "Event failed schema validation: <unknown>")),
    ),
  );

export const matchesName = (name: string, event: LandoEvent): boolean => name === "*" || event._tag === name;

export const matchesSpec = (spec: EventWaitSpec, event: LandoEvent): boolean => {
  if (!matchesName(spec.name, event)) return false;
  return spec.filter?.(event as never) ?? true;
};
