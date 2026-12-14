import { resolve } from "node:path";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { validateText } from "@lando/scaffold/prompt-validation";
import {
  type CompiledTemplateSource,
  type TemplateScopes,
  evaluate,
  invalidManifest,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { CommandInputValidationError, PromptValidationError } from "@lando/sdk/errors";
import { PromptAnswer, PromptChoice, TemplateQuestion } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Schema, Struct } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { InvalidCliInvocationError } from "../command-input";
import { LANDO_FLAGS } from "../lando-flags";
import { parseAnswerFlags, readAnswersFile, resolveInteractivityGate } from "../prompts/answer-flags";
import { stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { TemplateTargetError } from "./files";

const reserved = new Set([
  ...Object.keys(builtInMeta("apps:create").flags ?? {}),
  ...LANDO_FLAGS.filter((flag) => flag.spelling.startsWith("--")).map((flag) => flag.spelling.slice(2)),
  "trust",
  "checksum",
  "index-url",
  "no-start",
  "keep-failed",
  "abort",
]);
// The describe wire envelope deliberately projects only its documented fields.
const describedKeys = [
  "name",
  "type",
  "message",
  "default",
  "validate",
  "choices",
  "when",
  "choicesFrom",
] as const;
export const DescribedQuestion = TemplateQuestion.mapFields(
  (fields) => ({ ...Struct.pick(fields, describedKeys), flag: fields.flag, address: Schema.String }),
  // The choices check applies unchanged to the projected choice fields.
  { unsafePreserveChecks: true },
);
const questionFlag = (question: TemplateQuestion) => {
  const key = question.flag ?? question.name;
  return reserved.has(question.name) || reserved.has(key) ? undefined : key;
};

type NamedQuestion = Pick<TemplateQuestion, "name" | "type">;

export const describeQuestions = Effect.fnUntraced(function* <Q extends TemplateQuestion>(
  declarations: readonly Q[],
) {
  const questions = declarations.map((declaration) => {
    const question = Struct.pick(declaration, describedKeys);
    const flag = questionFlag(declaration);
    return { ...question, address: declaration.name, ...(flag ? { flag } : {}) };
  });
  const known = new Map<string, NamedQuestion>();
  for (const question of questions) {
    if (!question.flag) continue;
    if (known.has(question.flag))
      return yield* Effect.fail(invalidManifest(`Duplicate question flag --${question.flag}.`));
    known.set(question.flag, question);
  }
  return { questions, known };
});

type TemplateOperation = "validate" | "create" | "create-git";

export const templateUsageError = (operation: TemplateOperation, message: string) =>
  new InvalidCliInvocationError({
    commandId: operation === "validate" ? "meta:templates:validate" : "apps:create",
    message,
    remediation:
      operation === "create-git"
        ? "Run lando create <git-locator> --describe to check question names and flags."
        : "Run lando create ./template --describe to check question names and flags.",
  });

interface TemplateArgumentInput {
  readonly flags: Readonly<Record<string, unknown>>;
  readonly tokens: readonly string[];
  readonly cwd: string;
  readonly operation: TemplateOperation;
}

export const bindTemplateTokens = Effect.fnUntraced(function* (
  known: ReadonlyMap<string, NamedQuestion>,
  { tokens, operation }: Pick<TemplateArgumentInput, "tokens" | "operation">,
) {
  const usage = (message: string) => templateUsageError(operation, message);
  const named = new Map<string, string>();
  let destination: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (!token.startsWith("-")) {
      if (destination !== undefined) return yield* Effect.fail(usage("Expected only one destination."));
      destination = token;
      continue;
    }
    const [key] = token.split("=", 1);
    const question = key?.startsWith("--") ? known.get(key.slice(2)) : undefined;
    if (!question) return yield* Effect.fail(usage(`Unknown template flag ${key}.`));
    const value = token.includes("=")
      ? token.slice(token.indexOf("=") + 1)
      : question.type === "confirm"
        ? "true"
        : tokens[++i];
    if (value === undefined || (value.startsWith("--") && !token.includes("=")))
      return yield* Effect.fail(usage(`Missing value for ${key}.`));
    const previous = named.get(question.name);
    named.set(
      question.name,
      question.type === "multiselect" && previous !== undefined ? `${previous},${value}` : value,
    );
  }
  return { destination, named: Object.fromEntries(named) };
});

export const readTemplateAnswers = Effect.fnUntraced(function* ({
  flags,
  cwd,
  operation,
}: Omit<TemplateArgumentInput, "tokens">) {
  const usage = (message: string) => templateUsageError(operation, message);
  const file = stringFlag(flags, "answers");
  const fromFile =
    file === undefined
      ? {}
      : yield* Effect.tryPromise({
          try: () => readAnswersFile(resolve(cwd, file)),
          catch: () => usage("Expected a JSON file of string answers."),
        });
  const pairs = stringArrayFlag(flags, "answer");
  const supplied = parseAnswerFlags(pairs);
  if (operation === "create-git" && Object.keys(supplied).length !== pairs.length)
    return yield* new CommandInputValidationError({
      target: "apps:create",
      kind: "flag",
      field: "answer",
      reason: "invalid",
      message: "Invalid or duplicate template answer.",
      remediation: "Pass each answer once as --answer key=value.",
    });
  if (pairs.some((pair) => pair.indexOf("=") < 1)) return yield* usage("Use --answer key=value.");
  return {
    explicit: { ...fromFile, ...supplied },
    ...resolveInteractivityGate({
      yes: flags.yes === true,
      interactive: flags.interactive === true,
      noInteractive: flags["no-interactive"] === true || flags.format === "json",
    }),
  };
});

export const templateArguments = Effect.fnUntraced(function* (
  known: ReadonlyMap<string, NamedQuestion>,
  input: TemplateArgumentInput,
) {
  const { destination, named } = yield* bindTemplateTokens(known, input);
  const { explicit, ...interaction } = yield* readTemplateAnswers(input);
  return { destination, explicit: { ...explicit, ...named }, ...interaction };
});

export const projectName = (flags: Readonly<Record<string, unknown>>) => {
  const name = stringFlag(flags, "name");
  if (name !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(name))
    return Effect.fail(
      new TemplateTargetError({
        message: "Invalid project name.",
        remediation:
          "Pass --name starting with a letter or digit and using only letters, digits, hyphens, or underscores.",
      }),
    );
  return Effect.succeed(name);
};

export const enabled = Effect.fnUntraced(function* (condition: string | undefined, scopes: TemplateScopes) {
  if (condition === undefined) return true;
  const value = yield* evaluate(condition, scopes);
  if (typeof value !== "boolean")
    return yield* Effect.fail(invalidManifest("A when expression must produce a boolean."));
  return value;
});

function invalidAnswer(
  error: PromptValidationError,
  question: TemplateQuestion,
  value: unknown,
  destination: string,
) {
  const flag = questionFlag(question);
  const prefix = flag ? `--${flag}=` : `--answer ${question.name}=`;
  const suggestion = destination.replaceAll("-", "_");
  const useSuggestion =
    question.type === "text" &&
    value === destination &&
    /^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(suggestion) &&
    suggestion !== destination &&
    validateText(question, suggestion).ok;
  return new PromptValidationError({
    message: error.message,
    promptName: error.promptName,
    promptType: error.promptType,
    issue: error.issue,
    remediation: `Supply a valid template answer with ${prefix}${useSuggestion ? suggestion : "<value>"}.`,
  });
}

export const resolvePrompts = Effect.fnUntraced(function* (
  source: CompiledTemplateSource,
  base: Omit<TemplateScopes, "answers" | "values">,
  input: Effect.Success<ReturnType<typeof templateArguments>>,
) {
  const interaction = yield* InteractionService;
  const answers: Record<string, PromptAnswer> = {};
  const values: Record<string, unknown> = {};
  const scopes = { ...base, answers, values };
  for (const [index, batch] of source.valueBatches.entries()) {
    for (const [name, expression] of batch) values[name] = yield* evaluate(expression, scopes);
    const declaration = source.questions[index];
    if (declaration === undefined) break;
    const { when, choicesFrom, default: initial, flag: _, ...question } = declaration;
    const ask = yield* enabled(when, scopes);
    if (!ask && Object.hasOwn(input.explicit, question.name))
      yield* publishCommandWarnings([
        {
          code: "LANDO_TEMPLATE_ANSWER_IGNORED",
          message: `Ignored the answer to skipped question ${question.name}.`,
          context: { question: question.name },
        },
      ]);
    if (!ask && initial === undefined) continue;
    const value =
      ask && Object.hasOwn(input.explicit, question.name)
        ? undefined
        : typeof initial === "string"
          ? yield* evaluate(initial, scopes)
          : initial;
    const choices = choicesFrom === undefined ? question.choices : yield* evaluate(choicesFrom, scopes);
    if (
      (value !== undefined && !Schema.is(PromptAnswer)(value)) ||
      (choices !== undefined && !Schema.is(Schema.Array(PromptChoice))(choices))
    )
      return yield* Effect.fail(invalidManifest(`Invalid default or choices for ${question.name}.`));
    const result = yield* interaction
      .promptAll(
        [
          {
            ...question,
            ...(value === undefined ? {} : { default: value }),
            ...(choices === undefined ? {} : { choices }),
          },
        ],
        {
          mode: ask ? input.mode : "non-interactive",
          yes: input.yes,
          answers: ask ? input.explicit : {},
          cwd: base.destination.path,
        },
      )
      .pipe(
        mapFailures((error) =>
          error._tag === "PromptValidationError" && ask
            ? invalidAnswer(error, declaration, value, base.destination.name)
            : error,
        ),
      );
    Object.assign(answers, result);
  }
  return scopes;
});
