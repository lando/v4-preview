import type { RedactionServiceShape } from "@lando/redaction/service";
import { mapFailures, redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";

import { EventError } from "@lando/sdk/errors";
import { RenderEvent } from "@lando/sdk/events";
import type { PublishRender } from "@lando/sdk/plugins";
import type { EventService } from "@lando/sdk/services";
import { type Context, Effect, Schema } from "effect";
import { diagnosticRedactionOptions } from "../services/diagnostic-redaction.ts";

export const makePublishRender = (
  events: Context.Service.Shape<typeof EventService>,
  redaction: RedactionServiceShape,
): PublishRender =>
  Effect.fnUntraced(function* (event) {
    const redactor = yield* redaction.forProfile("secrets", yield* diagnosticRedactionOptions());
    const decoded = yield* Schema.decodeUnknownEffect(RenderEvent)(
      redactValueWithPolicy(redactor, structuralRedaction(RenderEvent, "type"), event),
    ).pipe(
      mapFailures(
        (cause) =>
          new EventError({
            event: event._tag,
            message: `Plugin render event failed schema decoding: ${event._tag}`,
            cause,
            remediation:
              "Fix the failing event handler or emitter, then re-run the operation that publishes it.",
          }),
      ),
    );
    yield* events.publish(decoded);
  });
