import { CommandConfirmationError } from "@lando/sdk/errors";
import { InteractionService, interactionErrorConfirmationReason } from "@lando/sdk/services";
import { Effect } from "effect";

/** What a pull or push is about to overwrite, for whoever has to approve it. */
export interface RemoteSyncQuestion {
  readonly commandId: "app:pull" | "app:push";
  readonly message: string;
  readonly steps: ReadonlyArray<string>;
}

/** Succeeds only when somebody approved the question. */
export type RemoteSyncConfirmation = (
  question: RemoteSyncQuestion,
) => Effect.Effect<void, CommandConfirmationError>;

export const refuseRemoteSync = (
  { commandId, steps }: RemoteSyncQuestion,
  reason: CommandConfirmationError["reason"],
) =>
  new CommandConfirmationError({
    reason,
    commandId,
    flag: "yes",
    steps,
    message:
      reason === "declined"
        ? "Remote sync was not confirmed; nothing was changed."
        : "Remote sync requires confirmation, and nobody could be asked.",
    remediation: "Check the selected remote and environment, then retry with --yes (`yes: true` in the API).",
  });

/** App handle calls ask through the host's own InteractionService, and only when it can reach a person. */
export const confirmRemoteSyncWithInteraction: RemoteSyncConfirmation = (question) =>
  Effect.gen(function* () {
    const interaction = yield* Effect.serviceOption(InteractionService);
    if (interaction._tag === "None" || !(yield* interaction.value.isInteractive))
      return yield* refuseRemoteSync(question, "non-interactive");
    const confirmed = yield* interaction.value
      .confirm({ message: question.message, default: false })
      .pipe(
        Effect.catch((error) =>
          Effect.fail(refuseRemoteSync(question, interactionErrorConfirmationReason(error))),
        ),
      );
    if (!confirmed) return yield* refuseRemoteSync(question, "declined");
  }).pipe(Effect.scoped);
