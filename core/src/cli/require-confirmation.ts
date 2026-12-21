import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { CommandConfirmationError } from "@lando/sdk/errors";
import { InteractionService, interactionErrorConfirmationReason } from "@lando/sdk/services";
import { type Context, Effect, Option } from "effect";

const unavailable = (message: string) =>
  new CommandConfirmationError({
    reason: "non-interactive",
    message: `This command requires confirmation, but Lando could not present the prompt. ${message}`,
    remediation: "Re-run where the prompt can be displayed, or pass --yes to skip it.",
  });

const declined = (message: string) =>
  new CommandConfirmationError({
    reason: "declined",
    message: `Command cancelled; nothing was changed. ${message}`,
    remediation: "Re-run and confirm, or pass --yes.",
  });

export const canRequestConfirmation = Effect.gen(function* () {
  const prompt = yield* Effect.serviceOption(ConfirmationPrompt);
  if (Option.isSome(prompt)) return prompt.value.canPresent;
  const interaction = yield* Effect.serviceOption(InteractionService);
  return Option.isSome(interaction) ? yield* interaction.value.isInteractive : false;
});

export type ConsentAnswer = "accepted" | "declined" | "unavailable";

/** Ask one yes/no question through an interaction service; a cancelled or invalid answer is a no. */
export const confirmThroughInteraction = (
  interaction: Context.Service.Shape<typeof InteractionService>,
  message: string,
): Effect.Effect<ConsentAnswer> =>
  Effect.gen(function* () {
    if (!(yield* interaction.isInteractive)) return "unavailable" as const;
    return yield* interaction.confirm({ message, default: false }).pipe(
      Effect.map((confirmed): ConsentAnswer => (confirmed ? "accepted" : "declined")),
      Effect.catch((error) =>
        Effect.succeed(
          interactionErrorConfirmationReason(error) === "declined"
            ? ("declined" as const)
            : ("unavailable" as const),
        ),
      ),
    );
  }).pipe(Effect.scoped);

/** Ask through the host's confirmation prompt when one is supplied, otherwise through the interaction service. */
export const askForConsent = Effect.fnUntraced(function* (message: string) {
  const prompt = yield* Effect.serviceOption(ConfirmationPrompt);
  if (Option.isSome(prompt)) return yield* prompt.value.confirm({ message });
  const interaction = yield* Effect.serviceOption(InteractionService);
  return Option.isSome(interaction)
    ? yield* confirmThroughInteraction(interaction.value, message)
    : ("unavailable" as const);
});

export const requireConfirmation = Effect.fnUntraced(function* (options: {
  readonly yes: boolean;
  readonly message: string;
}) {
  if (options.yes) return;
  const answer = yield* askForConsent(options.message);
  switch (answer) {
    case "accepted":
      return;
    case "declined":
      return yield* declined(options.message);
    case "unavailable":
      return yield* unavailable(options.message);
    default:
      return answer satisfies never;
  }
});
