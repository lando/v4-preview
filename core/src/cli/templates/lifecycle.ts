import type { TemplateEvent } from "@lando/sdk/events";
import { Telemetry } from "@lando/sdk/services";
import {
  type TemplatePublicationSource,
  type TemplatePublicationStepKind,
  recordTemplateCompletionTelemetry,
} from "@lando/telemetry/events";
import { Cause, DateTime, Effect, type Exit, Option } from "effect";
import { preserveOperationResult, publishOptionalEvent } from "../commands/optional-event-publish";

const settlementOutcome = (exit: Exit.Exit<unknown, unknown>) =>
  exit._tag === "Success" ? "success" : Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failure";

const observeTemplateOperation = (operation: "acquire" | "run") =>
  Effect.fnUntraced(function* <A, E, R>(
    sourceKind: TemplateEvent["sourceKind"],
    execute: Effect.Effect<A, E, R>,
  ) {
    const timestamp = yield* DateTime.now;
    // Publication can deliver the pre-event before its effect returns.
    return yield* publishOptionalEvent({
      _tag: `pre-template-${operation}`,
      scope: "template",
      sourceKind,
      timestamp,
    }).pipe(
      Effect.andThen(execute),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const settle = publishOptionalEvent({
            _tag: `post-template-${operation}`,
            scope: "template",
            sourceKind,
            timestamp: yield* DateTime.now,
            outcome: settlementOutcome(exit),
          });
          // Only acquisition can still be vetoed after success. A completed run has committed.
          yield* operation === "acquire" && exit._tag === "Success"
            ? settle
            : settle.pipe(preserveOperationResult);
        }),
      ),
    );
  });

export const observeTemplateAcquire = observeTemplateOperation("acquire");
export const observeTemplateRun = observeTemplateOperation("run");

// A successful create batch confirms its outputs. On other exits completion is unknown.
export const observeTemplatePublication = <E, R>(
  source: TemplatePublicationSource,
  publish: Effect.Effect<readonly TemplatePublicationStepKind[], E, R>,
): Effect.Effect<readonly TemplatePublicationStepKind[], E, R> =>
  publish.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        const telemetry = yield* Effect.serviceOption(Telemetry);
        if (Option.isNone(telemetry)) return;
        yield* recordTemplateCompletionTelemetry(
          telemetry.value,
          source,
          settlementOutcome(exit),
          exit._tag === "Success" ? exit.value : [],
        );
      }).pipe(Effect.catchCause(() => Effect.void)),
    ),
  );
