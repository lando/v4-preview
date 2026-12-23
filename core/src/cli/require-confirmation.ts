import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { CommandConfirmationError } from "@lando/sdk/errors";
import { InteractionService, interactionErrorConfirmationReason } from "@lando/sdk/services";
import { type Context, Effect, Option } from "effect";
import { booleanFlag, specFlagsOf } from "./spec/input-coercion";
import { isUnattendedRun } from "./unattended-run";

const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_STEP_BYTES = 1024;
const MAX_STEPS = 50;
const CUT_NOTICE = "\n(The rest of this question is too long and is not shown.)";

/** Keep whole characters up to a byte limit. */
export const boundedText = (text: string, maxBytes: number): string => {
  let result = "";
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    result += character;
  }
  return result;
};

const fitsQuestion = (message: string): boolean => Buffer.byteLength(message) <= MAX_MESSAGE_BYTES;

const boundedQuestion = (message: string): string =>
  fitsQuestion(message)
    ? message
    : `${boundedText(message, MAX_MESSAGE_BYTES - Buffer.byteLength(CUT_NOTICE))}${CUT_NOTICE}`;

const boundedSteps = (steps: ReadonlyArray<string>): ReadonlyArray<string> => {
  const shown = steps.length > MAX_STEPS ? steps.slice(0, MAX_STEPS - 1) : steps;
  const bounded = shown.map((step) => boundedText(step, MAX_STEP_BYTES));
  return shown.length === steps.length ? bounded : [...bounded, `and ${steps.length - shown.length} more`];
};

export interface ConfirmationRequest {
  /** Canonical id of the command that asks. */
  readonly commandId: string;
  /** The invocation already answered yes. */
  readonly yes: boolean;
  /** The flag that answers the question; `yes` unless the command declares its own acknowledgement. */
  readonly flag?: string;
  /** The question, naming what will be deleted or overwritten. */
  readonly message: string;
  /** Refuse a question too long to show whole instead of cutting it. */
  readonly complete?: boolean;
  /** What the command will do, in order; carried on the error when nobody approves. */
  readonly steps?: ReadonlyArray<string>;
  /** The caller asked never to be prompted, so only `yes` can approve. */
  readonly noInteractive?: boolean;
  /** The command reads stdin as data, so nobody can answer there and only the flag can approve. */
  readonly stdinIsData?: boolean;
  /** A narrower choice than approving everything, such as `or pass --keep-scratch to keep them`. */
  readonly alternative?: string;
}

// The question stays on the interaction surface: it can carry mount and path detail that must not
// leak into machine output on stdout. `steps` do reach it, so they name only what is removed.
export const confirmationRefusal = (
  reason: "declined" | "non-interactive",
  request: Omit<ConfirmationRequest, "yes" | "message">,
  why: { readonly message: string; readonly remediation: string } | undefined = undefined,
) => {
  const flag = request.flag ?? "yes";
  const alternative = request.alternative === undefined ? "" : `, ${request.alternative}`;
  return new CommandConfirmationError({
    reason,
    commandId: request.commandId,
    flag,
    ...(request.steps === undefined ? {} : { steps: boundedSteps(request.steps) }),
    ...(why ??
      (reason === "declined"
        ? {
            message: "Command cancelled; nothing was changed.",
            remediation: `Re-run and confirm, or pass --${flag}${alternative}.`,
          }
        : {
            message: "This command requires confirmation, but Lando could not present the prompt.",
            remediation:
              request.stdinIsData === true
                ? `Pass --${flag}. Stdin carries the data this command reads, so Lando cannot ask there${alternative}.`
                : `Re-run where the prompt can be displayed, or pass --${flag} to skip it${alternative}.`,
          })),
  });
};

const canRequestConfirmation = Effect.gen(function* () {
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

export const requireConfirmation = Effect.fnUntraced(function* (request: ConfirmationRequest) {
  if (request.yes) return;
  const mayAsk = request.noInteractive !== true && request.stdinIsData !== true;
  if (mayAsk && request.complete === true && !fitsQuestion(request.message)) {
    const alternative = request.alternative === undefined ? "" : `, ${request.alternative}`;
    return yield* confirmationRefusal("non-interactive", request, {
      message: "This command requires confirmation, but its question is too long to show in full.",
      remediation: `Pass --${request.flag ?? "yes"} to approve it without the question${alternative}.`,
    });
  }
  const answer = mayAsk ? yield* askForConsent(boundedQuestion(request.message)) : ("unavailable" as const);
  switch (answer) {
    case "accepted":
      return;
    case "declined":
      return yield* confirmationRefusal("declined", request);
    case "unavailable":
      return yield* confirmationRefusal("non-interactive", request);
    default:
      return answer satisfies never;
  }
});

/**
 * The one way a built-in command asks. `--yes` answers it, and a run nobody watches is refused
 * without asking; both are read from the command's own input.
 */
export const confirmCommand = Effect.fnUntraced(function* (
  input: unknown,
  question: Pick<ConfirmationRequest, "commandId" | "message" | "complete" | "steps" | "alternative">,
) {
  yield* requireConfirmation({
    ...question,
    yes: booleanFlag(specFlagsOf(input), "yes"),
    noInteractive: yield* isUnattendedRun(input),
  });
});

/** Whether `confirmCommand` could show its question for this input. */
export const canConfirmCommand = Effect.fnUntraced(function* (input: unknown) {
  return !(yield* isUnattendedRun(input)) && (yield* canRequestConfirmation);
});
