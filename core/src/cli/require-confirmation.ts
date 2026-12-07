import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";

export class CommandConfirmationError extends Schema.TaggedError<CommandConfirmationError>()(
  "CommandConfirmationError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    reason: Schema.Literals(["declined", "non-interactive"]),
  },
) {}

const unavailable = () =>
  new CommandConfirmationError({
    reason: "non-interactive",
    message:
      "This command requires confirmation before changing the app, but Lando could not present the prompt.",
    remediation: "Re-run where the prompt can be displayed, or pass --yes to skip it.",
  });

const declined = () =>
  new CommandConfirmationError({
    reason: "declined",
    message: "Command cancelled. The app was not changed.",
    remediation: "Re-run and confirm, or pass --yes.",
  });

export const canRequestConfirmation = Effect.gen(function* () {
  const prompt = yield* Effect.serviceOption(ConfirmationPrompt);
  if (Option.isSome(prompt)) return prompt.value.canPresent;
  const interaction = yield* Effect.serviceOption(InteractionService);
  return Option.isSome(interaction) ? yield* interaction.value.isInteractive : false;
});

export const requireConfirmation = Effect.fnUntraced(function* (options: {
  readonly yes: boolean;
  readonly message: string;
}) {
  if (options.yes) return;
  const prompt = yield* Effect.serviceOption(ConfirmationPrompt);
  if (Option.isSome(prompt)) {
    const answer = yield* prompt.value.confirm({ message: options.message });
    switch (answer) {
      case "accepted":
        return;
      case "declined":
        return yield* declined();
      case "unavailable":
        return yield* unavailable();
      default:
        return answer satisfies never;
    }
  }
  const interaction = yield* Effect.serviceOption(InteractionService);
  if (Option.isNone(interaction) || !(yield* interaction.value.isInteractive)) {
    return yield* unavailable();
  }
  const confirmed = yield* interaction.value.confirm({ message: options.message, default: false }).pipe(
    Effect.catch((error) => {
      switch (error._tag) {
        case "InteractionRequiredError":
        case "InteractionUnavailableError":
          return Effect.fail(unavailable());
        case "InteractionCancelledError":
        case "PromptValidationError":
        case "ChoicesUnavailableError":
          return Effect.succeed(false);
        default:
          return error satisfies never;
      }
    }),
  );
  if (!confirmed) return yield* declined();
}, Effect.scoped);
