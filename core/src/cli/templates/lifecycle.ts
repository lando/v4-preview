import type { TemplateEvent } from "@lando/sdk/events";
import { Cause, DateTime, Effect } from "effect";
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
