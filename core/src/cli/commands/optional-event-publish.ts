import { EventService } from "@lando/sdk/services";
import { Cause, type Context, Effect, Option } from "effect";

export const publishOptionalEvent = (
  event: Parameters<Context.Service.Shape<typeof EventService>["publish"]>[0],
) =>
  Effect.serviceOption(EventService).pipe(
    Effect.flatMap((events) =>
      Option.match(events, {
        onSome: (service) => {
          // CLI lifecycle events are observations, even when a subscriber requests abortOnError.
          const published = service.publish(event);
          if (!event._tag.startsWith("cli-")) return published;
          // A start observation may fail, but cancellation must still prevent the work.
          if (!event._tag.endsWith("-start")) return published.pipe(preserveOperationResult);
          return published.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause) || Cause.hasDies(cause) ? Effect.failCause(cause) : Effect.void,
            ),
          );
        },
        onNone: () => Effect.void,
      }),
    ),
  );

/** Observations cannot replace committed results, nonzero exits, or earlier failures. */
export const preserveOperationResult = Effect.catchCause(() => Effect.void);
