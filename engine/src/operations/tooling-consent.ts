import type { ToolingInputSubject } from "@lando/landofile/tooling-input";
import { RedactionService } from "@lando/redaction/service";
import { boundedDiagnosticSummary } from "@lando/sdk/command-result";
import { CommandConfirmationError, type ToolingInputError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Option } from "effect";

/**
 * Succeeds only when this one run of a destructive task is approved. A caller that omits it is
 * refused, and a nested run never inherits the one its parent was given.
 */
export type ConfirmDestructiveTooling = (request: {
  readonly commandId: string;
  /** The redacted, bounded question. */
  readonly message: string;
}) => Effect.Effect<void, CommandConfirmationError | ToolingInputError>;

/** How one run answers for a destructive task or script; without either it is refused before it runs. */
export interface ToolingConsent {
  /** Approves this run. */
  readonly yes?: boolean | undefined;
  /** Asks for approval when `yes` was not given. */
  readonly confirm?: ConfirmDestructiveTooling;
}

const refuse: ConfirmDestructiveTooling = ({ commandId }) =>
  Effect.fail(
    new CommandConfirmationError({
      reason: "non-interactive",
      commandId,
      flag: "yes",
      message: `${commandId} is destructive and was not approved, so it did not run.`,
      remediation: "Pass `yes: true` to approve this run.",
    }),
  );

const destructiveQuestion = Effect.fnUntraced(function* (name: string, summary: string | undefined) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets")
    : createRedactor("secrets");
  const authored = summary?.replace(/\s+/gu, " ").trim() ?? "";
  const purpose =
    authored === ""
      ? "This can delete or overwrite data."
      : /[.!?]$/u.test(authored)
        ? authored
        : `${authored}.`;
  // Bounded before the command is appended, so a long summary cannot push out what runs.
  return escapeDiagnosticText(
    `${boundedDiagnosticSummary(redactor.redactString(purpose))} Run \`lando ${redactor.redactString(name)}\`?`,
  );
});

/** Asks before a destructive target runs; every other target passes. */
export const requireToolingConsent = Effect.fnUntraced(function* (
  target: Pick<ToolingInputSubject, "name"> & { readonly destructive: boolean; readonly summary?: string },
  consent: ToolingConsent,
) {
  if (!target.destructive || consent.yes === true) return;
  yield* (consent.confirm ?? refuse)({
    commandId: `app:${target.name}`,
    message: yield* destructiveQuestion(target.name, target.summary),
  });
});
