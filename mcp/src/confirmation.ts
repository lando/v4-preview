import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import type { Redactor } from "@lando/sdk/secrets";
import { Deferred, Duration, Effect, Option } from "effect";
import { McpServerClient } from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

const ELICITATION_TIMEOUT = Duration.seconds(120);

const elicitConfirmation = Effect.fn("McpService.elicitConfirmation")(
  function* (message: string, _inputEnded: Deferred.Deferred<void>) {
    const session = yield* McpServerClient;
    const client = yield* session.getClient;
    const response = yield* client.elicit({
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Confirm", description: "Approve this operation." },
        },
        required: ["confirm"],
      },
    });
    switch (response.action) {
      case "accept":
        return response.content?.confirm === true ? ("accepted" as const) : ("declined" as const);
      case "decline":
      case "cancel":
        return "declined" as const;
    }
  },
  // An elicitation sent after the server read EOF has no reply to wait for; only the timeout ends it.
  (effect, _message, inputEnded) =>
    Effect.timeoutOrElse(effect, {
      duration: ELICITATION_TIMEOUT,
      orElse: () =>
        Effect.map(Deferred.isDone(inputEnded), (ended) =>
          ended ? ("unavailable" as const) : ("declined" as const),
        ),
    }),
  Effect.catch(() => Effect.succeed("unavailable" as const)),
  Effect.scoped,
);

/** The tool call a confirmation belongs to; the elicitation message names both. */
interface ConfirmationTarget {
  readonly toolId: string;
  /** Directory of the app the call targets. */
  readonly app: string;
}

export const confirmationPrompt = Effect.fnUntraced(function* (
  target: ConfirmationTarget,
  redactor: Redactor,
  inputEnded: Deferred.Deferred<void>,
) {
  const capabilities = yield* McpServer.clientCapabilities;
  const session = yield* Effect.serviceOption(McpServerClient);
  if (capabilities.elicitation === undefined || Option.isNone(session)) {
    return ConfirmationPrompt.of({ canPresent: false, confirm: () => Effect.succeed("unavailable") });
  }
  const prefix = Array.from(
    redactor.redactString(`${target.toolId} on the app at ${target.app}: `),
    (char) => {
      const code = char.charCodeAt(0);
      return code < 0x20 || (code >= 0x7f && code <= 0x9f)
        ? `\\u${code.toString(16).padStart(4, "0")}`
        : char;
    },
  ).join("");
  // A client that closed stdin can never answer a new elicitation. One already sent ends with the
  // client's answer, or with the error reply the stdio guard gives it at EOF, in stream order.
  return ConfirmationPrompt.of({
    get canPresent() {
      return !Deferred.isDoneUnsafe(inputEnded);
    },
    confirm: ({ message }) =>
      Effect.suspend(() =>
        Deferred.isDoneUnsafe(inputEnded)
          ? Effect.succeed("unavailable" as const)
          : elicitConfirmation(`${prefix}${redactor.redactString(message)}`, inputEnded).pipe(
              Effect.provideService(McpServerClient, session.value),
            ),
      ),
  });
});
