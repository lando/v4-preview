import type { AskMissingToolingInput } from "@lando/engine/operations/tooling";
import type { UnansweredToolingInput } from "@lando/landofile/tooling-input";
import { isStdioRendererIO } from "@lando/renderer/io";
import { mapFailures } from "@lando/sdk/command-result";
import { ToolingInputError } from "@lando/sdk/errors";
import type { PromptSpec, ToolingInputValues } from "@lando/sdk/schema";
import { type InteractionError, InteractionService, type InteractionServiceShape } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";

type AskedFlag = UnansweredToolingInput["flags"][number];
type AskedArg = UnansweredToolingInput["args"][number];

interface Question {
  readonly group: "flags" | "args";
  readonly name: string;
  /** How the caller passes the value instead of answering. With `=`, redaction masks `<value>` for a flag named like a secret. */
  readonly spelling: string;
  readonly spec: PromptSpec;
}

/** A value question follows its declaration: a list for choices, text otherwise; blank omits an optional one. */
const valueSpec = (
  input: { readonly choices?: ReadonlyArray<string>; readonly default?: string; readonly required: boolean },
  base: Pick<PromptSpec, "name" | "message">,
): PromptSpec => ({
  ...base,
  type: input.choices === undefined ? "text" : "select",
  ...(input.choices === undefined ? {} : { choices: input.choices }),
  ...(input.default === undefined
    ? input.required
      ? {}
      : { validate: { optional: true } }
    : { default: input.default }),
});

const secretSpec = (required: boolean, base: Pick<PromptSpec, "name" | "message">): PromptSpec => ({
  ...base,
  type: "secret",
  ...(required ? {} : { validate: { optional: true } }),
});

const flagQuestion = (flag: AskedFlag): Question => {
  const base = { name: `flags.${flag.name}`, message: flag.prompt.message };
  if (flag.boolean)
    return {
      group: "flags",
      name: flag.name,
      spelling: `--${flag.name}`,
      // A required switch must be answered; an optional one answers no unless its default says yes.
      spec: {
        ...base,
        type: "confirm",
        ...(flag.required ? {} : { default: flag.sensitive ? false : (flag.default ?? false) }),
      },
    };
  return {
    group: "flags",
    name: flag.name,
    spelling: `--${flag.name} <value>`,
    spec: flag.sensitive ? secretSpec(flag.required, base) : valueSpec(flag, base),
  };
};

const argQuestion = (arg: AskedArg): Question => {
  const base = { name: `args.${arg.name}`, message: arg.prompt.message };
  return {
    group: "args",
    name: arg.name,
    spelling: `<${arg.name}>`,
    spec: arg.sensitive ? secretSpec(arg.required, base) : valueSpec(arg, base),
  };
};

const notAsked = (
  request: Parameters<AskMissingToolingInput>[0],
  questions: ReadonlyArray<Question>,
  error: InteractionError,
): ToolingInputError => {
  const only = questions.length === 1 ? questions[0] : undefined;
  return new ToolingInputError({
    message:
      error._tag === "InteractionCancelledError"
        ? `Input for lando ${request.subject.name} was not given: the question was cancelled.`
        : `Lando could not ask for input to lando ${request.subject.name} (${error._tag}).`,
    tool: request.subject.name,
    ...(only === undefined ? {} : { field: only.name }),
    ...(request.subject.source === undefined ? {} : { source: request.subject.source }),
    remediation: `Run lando ${request.subject.name} again and answer, or pass ${questions
      .map(({ spelling }) => spelling)
      .join(", ")} on the command line.`,
  });
};

const NO_ANSWERS: ToolingInputValues = { flags: {}, args: {} };

/**
 * Asks for the inputs a tooling invocation left out, through the invocation's `InteractionService`.
 * A session that is not interactive asks nothing, so defaults and missing-input errors stand.
 */
export const askMissingToolingInput =
  (interaction: InteractionServiceShape): AskMissingToolingInput =>
  (request) =>
    Effect.gen(function* () {
      if (!(yield* interaction.isInteractive)) return NO_ANSWERS;
      const questions = [
        ...request.unanswered.flags.map(flagQuestion),
        ...request.unanswered.args.map(argQuestion),
      ];
      const answers = yield* interaction.promptAll(questions.map(({ spec }) => spec)).pipe(
        Effect.scoped,
        mapFailures((error) => notAsked(request, questions, error)),
      );
      const flags: Record<string, string | boolean> = {};
      const args: Record<string, string> = {};
      for (const question of questions) {
        const answer = Object.hasOwn(answers, question.spec.name) ? answers[question.spec.name] : undefined;
        switch (question.group) {
          case "flags":
            if (typeof answer === "string" || typeof answer === "boolean")
              Object.defineProperty(flags, question.name, { value: answer, enumerable: true });
            break;
          case "args":
            if (typeof answer === "string")
              Object.defineProperty(args, question.name, { value: answer, enumerable: true });
            break;
          default:
            question.group satisfies never;
        }
      }
      return { flags, args };
    });

/**
 * Hands `run` a way to ask for missing tooling input when this invocation prints for a person and
 * owns the process terminal. Machine output and in-process hosts with their own streams never ask.
 */
export const withToolingInputPrompts = <A, E, R>(
  input: { readonly human: boolean; readonly context: Pick<CliInvocationContext, "io"> | undefined },
  run: (askMissingInput: AskMissingToolingInput | undefined) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  input.human && (input.context === undefined || isStdioRendererIO(input.context.io))
    ? Effect.serviceOption(InteractionService).pipe(
        Effect.flatMap((interaction) =>
          run(Option.isSome(interaction) ? askMissingToolingInput(interaction.value) : undefined),
        ),
      )
    : run(undefined);
