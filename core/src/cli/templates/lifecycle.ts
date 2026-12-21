import type { TemplateEvent } from "@lando/sdk/events";
import { Telemetry } from "@lando/sdk/services";
import { type TemplatePublicationSource, recordTemplateCompletionTelemetry } from "@lando/telemetry/events";
import { Cause, DateTime, Effect, Option } from "effect";
import { publishOptionalEvent } from "../commands/optional-event-publish";

export const observeTemplateAcquire = Effect.fnUntraced(function* <A, E, R>(
  sourceKind: TemplateEvent["sourceKind"],
  execute: Effect.Effect<A, E, R>,
) {
  const timestamp = yield* DateTime.now;
  // Publication can deliver the pre-event before its effect returns.
  return yield* publishOptionalEvent({
    _tag: "pre-template-acquire",
    scope: "template",
    sourceKind,
    timestamp,
  }).pipe(
    Effect.andThen(execute),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        yield* publishOptionalEvent({
          _tag: "post-template-acquire",
          scope: "template",
          sourceKind,
          timestamp: yield* DateTime.now,
          outcome:
            exit._tag === "Success"
              ? "success"
              : Cause.hasInterruptsOnly(exit.cause)
                ? "interrupted"
                : "failure",
        });
      }),
    ),
  );
});

// The batch publisher observes settlement, but has no runtime step executor.
export const observeTemplatePublication = <A, E, R>(
  source: TemplatePublicationSource,
  publish: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  publish.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        const telemetry = yield* Effect.serviceOption(Telemetry);
        if (Option.isNone(telemetry)) return;
        const outcome =
          exit._tag === "Success"
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupted"
              : "failure";
        yield* recordTemplateCompletionTelemetry(telemetry.value, source, outcome);
      }).pipe(Effect.catchCause(() => Effect.void)),
    ),
  );
