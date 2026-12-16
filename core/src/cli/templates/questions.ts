import { resolve } from "node:path";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { validateText } from "@lando/scaffold/prompt-validation";
import {
  type CompiledTemplateSource,
  type TemplateScopes,
  evaluate,
  invalidManifest,
  manifestAt,
  qualifyTemplateName,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import {
  CommandInputValidationError,
  InteractionRequiredError,
  PromptValidationError,
} from "@lando/sdk/errors";
import { PromptAnswer, PromptChoice, TemplateQuestion } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Schema, Struct } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { InvalidCliInvocationError } from "../command-input";
import { LANDO_FLAGS } from "../lando-flags";
import { parseAnswerFlags, readAnswersFile, resolveInteractivityGate } from "../prompts/answer-flags";
import { stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { type LoadedTemplate, TemplateConflictError, TemplateTargetError } from "./files";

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

const describeQuestion = <Q extends TemplateQuestion>(declaration: Q, prefix?: string) => {
  const flag = prefix === undefined ? questionFlag(declaration) : undefined;
  return {
    ...Struct.pick(declaration, describedKeys),
    address: qualifyTemplateName(declaration.name, prefix),
    ...(flag ? { flag } : {}),
  };
};

export const describeQuestions = Effect.fnUntraced(function* <Q extends TemplateQuestion>(
  declarations: readonly Q[],
) {
  const questions = declarations.map((declaration) => describeQuestion(declaration));
  const known = new Map<string, NamedQuestion>();
  for (const question of questions) {
    if (!question.flag) continue;
    if (known.has(question.flag))
      return yield* Effect.fail(invalidManifest(`Duplicate question flag --${question.flag}.`));
    known.set(question.flag, question);
  }
  return { questions, known };
});

export const describeTemplateQuestions = Effect.fnUntraced(function* (template: LoadedTemplate) {
  const { questions, known } = yield* describeQuestions(template.source.questions);
  const mapped = new Map<string, string>();
  if (template.kind === "local")
    for (const [id, child] of template.children) {
      const mappings = child.step.answers ?? {};
      for (const name of Object.keys(mappings)) mapped.set(qualifyTemplateName(name, id), id);
      for (const question of child.template.source.questions)
        if (!Object.hasOwn(mappings, question.name)) questions.push(describeQuestion(question, id));
    }
  return { questions, known, mapped };
});

type TemplateOperation = "validate" | "create" | "create-git";

export const templateUsageError = (operation: TemplateOperation, message: string, remediation?: string) =>
  new InvalidCliInvocationError({
    commandId: operation === "validate" ? "meta:templates:validate" : "apps:create",
    message,
    remediation:
      remediation ??
      (operation === "create-git"
        ? "Run lando create <git-locator> --describe to check question names and flags."
        : "Run lando create ./template --describe to check question names and flags."),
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

const evaluateAt = (expression: string, scopes: TemplateScopes, location: string) =>
  evaluate(expression, scopes).pipe(mapFailures((error) => manifestAt(location, error)));

export const enabled = Effect.fnUntraced(function* (
  condition: string | undefined,
  scopes: TemplateScopes,
  location: string,
) {
  if (condition === undefined) return true;
  const value = yield* evaluateAt(condition, scopes, location);
  if (typeof value !== "boolean")
    return yield* Effect.fail(invalidManifest(`${location}: A when expression must produce a boolean.`));
  return value;
});

function invalidAnswer(
  error: Pick<PromptValidationError, "issue" | "promptType">,
  question: TemplateQuestion,
  value: unknown,
  destination: string,
  address: string,
  source: "mapped" | "skipped" | "input",
) {
  const flag = address === question.name ? questionFlag(question) : undefined;
  const prefix = flag ? `--${flag}=` : `--answer ${address}=`;
  const suggestion = destination.replaceAll("-", "_");
  const useSuggestion =
    question.type === "text" &&
    value === destination &&
    /^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(suggestion) &&
    suggestion !== destination &&
    validateText(question, suggestion).ok;
  return new PromptValidationError({
    message: `Invalid value for prompt "${address}": ${error.issue}`,
    promptName: address,
    promptType: error.promptType,
    issue: error.issue,
    remediation:
      source === "mapped"
        ? `Correct the parent template's answers mapping for ${address} or the parent answers it reads.`
        : source === "skipped"
          ? `Correct the default for skipped template question ${address}.`
          : `Supply a valid template answer with ${prefix}${useSuggestion ? suggestion : "<value>"}.`,
  });
}

const ignoredAnswer = (address: string) =>
  publishCommandWarnings([
    {
      code: "LANDO_TEMPLATE_ANSWER_IGNORED",
      message: `Ignored the answer to skipped question ${address}.`,
      context: { question: address },
    },
  ]);

interface MappedAnswers {
  readonly answers: Readonly<Record<string, PromptAnswer>>;
  readonly parentScopes: TemplateScopes;
}

// Typed mappings must keep choices and list elements intact. Path questions
// without an explicit valueType still use destination-relative path validation.
const mappedValueTypes = {
  text: "string",
  editor: "string",
  number: "number",
  confirm: "boolean",
  select: "choice",
  multiselect: "array",
} as const;

const mappingValidation = (question: TemplateQuestion) => {
  const valueType =
    question.validate?.valueType ?? (question.type === "path" ? undefined : mappedValueTypes[question.type]);
  return valueType === undefined ? question.validate : { ...question.validate, valueType };
};

type TemplatePromptInput = Effect.Success<ReturnType<typeof templateArguments>> & {
  readonly editorCwd?: string;
};

const resolvePrompts = Effect.fnUntraced(function* (
  source: CompiledTemplateSource,
  base: Omit<TemplateScopes, "answers" | "values">,
  input: TemplatePromptInput,
  prefix?: string,
  mapped?: MappedAnswers,
) {
  const interaction = yield* InteractionService;
  const answers: Record<string, PromptAnswer> = {};
  const values: Record<string, unknown> = {};
  const scopes = { ...base, answers, values };
  for (const [index, batch] of source.valueBatches.entries()) {
    for (const [name, expression] of batch)
      values[name] = yield* evaluateAt(expression, scopes, `Value ${qualifyTemplateName(name, prefix)}`);
    const declaration = source.questions[index];
    if (declaration === undefined) break;
    const { when, choicesFrom, default: initial, flag: _, ...question } = declaration;
    const address = qualifyTemplateName(question.name, prefix);
    const ask = yield* enabled(when, scopes, `Question ${address}`);
    const mapping =
      mapped && Object.hasOwn(mapped.answers, question.name) ? mapped.answers[question.name] : undefined;
    const usingMapping = ask && mapping !== undefined;
    const acceptingInput = ask && !usingMapping;
    if (!ask && (Object.hasOwn(input.explicit, address) || mapping !== undefined))
      yield* ignoredAnswer(address);
    if (!ask && initial === undefined) continue;
    let value: unknown;
    if (usingMapping && mapped !== undefined) {
      value =
        typeof mapping === "string"
          ? yield* evaluateAt(mapping, mapped.parentScopes, `Mapped answer ${address}`)
          : mapping;
    } else if (!(acceptingInput && Object.hasOwn(input.explicit, address))) {
      value =
        typeof initial === "string"
          ? yield* evaluateAt(initial, scopes, `Question ${address} default`)
          : initial;
    }
    const choices =
      choicesFrom === undefined
        ? question.choices
        : yield* evaluateAt(choicesFrom, scopes, `Question ${address} choices`);
    if (usingMapping && !Schema.is(PromptAnswer)(value))
      return yield* invalidManifest(`Mapped answer ${address} must produce a scalar or a list of scalars.`);
    if (
      (value !== undefined && !Schema.is(PromptAnswer)(value)) ||
      (choices !== undefined && !Schema.is(Schema.Array(PromptChoice))(choices))
    )
      return yield* Effect.fail(invalidManifest(`Invalid default or choices for ${address}.`));
    const validation = usingMapping ? mappingValidation(declaration) : question.validate;
    if (
      usingMapping &&
      question.type === "path" &&
      validation?.valueType === undefined &&
      typeof value !== "string"
    )
      return yield* invalidAnswer(
        { promptType: "path", issue: question.validate?.message ?? "a path mapping must produce a string" },
        declaration,
        value,
        base.destination.name,
        address,
        "mapped",
      );
    const canOfferEditor =
      question.type === "editor" &&
      acceptingInput &&
      !Object.hasOwn(input.explicit, address) &&
      input.mode !== "non-interactive" &&
      input.editorCwd !== undefined &&
      process.stdin.isTTY === true &&
      process.stdout.isTTY === true &&
      (yield* interaction.isInteractive);
    const editorLabel =
      question.type === "editor"
        ? Array.from(
            question.message
              .replace(/[\p{C}\p{Z}]/gu, " ")
              .replace(/ +/gu, " ")
              .trim(),
          )
            .slice(0, 120)
            .join("")
        : undefined;
    const message = question.type === "editor" ? editorLabel || address : question.message;
    const useEditor =
      canOfferEditor &&
      (yield* interaction.confirm({
        message: `Open your configured editor for ${message}? Choose No to type your answer.`,
        default: false,
        yes: false,
      }));
    const result = yield* interaction
      .promptAll(
        [
          {
            ...question,
            type: question.type === "editor" && !useEditor ? "text" : question.type,
            name: address,
            message: prefix === undefined ? message : `${message} (${address})`,
            ...(validation === undefined ? {} : { validate: validation }),
            ...(value === undefined ? {} : { default: value }),
            ...(choices === undefined ? {} : { choices }),
          },
        ],
        {
          mode: acceptingInput ? input.mode : "non-interactive",
          yes: canOfferEditor ? false : input.yes,
          answers: acceptingInput ? input.explicit : {},
          cwd: useEditor ? (input.editorCwd ?? base.destination.path) : base.destination.path,
        },
      )
      .pipe(
        mapFailures((error) => {
          if (error._tag === "PromptValidationError")
            return invalidAnswer(
              error,
              declaration,
              value,
              base.destination.name,
              address,
              usingMapping ? "mapped" : ask ? "input" : "skipped",
            );
          if (error._tag === "InteractionRequiredError")
            return new InteractionRequiredError({
              message: `Missing required answer for prompt "${address}".`,
              promptName: address,
              remediation: `Supply a template answer with --answer ${address}=<value> or run interactively.`,
            });
          return error;
        }),
      );
    const answer = Object.hasOwn(result, address) ? result[address] : undefined;
    if (answer !== undefined) answers[question.name] = answer;
  }
  return scopes;
});

/** Inactive applications retain their declarations and prefix, but have no scope. */
export interface ResolvedTemplateApplication {
  readonly template: LoadedTemplate;
  readonly prefix?: string;
  readonly scopes: TemplateScopes | undefined;
}

export const resolveTemplatePrompts = Effect.fnUntraced(function* (
  template: LoadedTemplate,
  base: Omit<TemplateScopes, "answers" | "values">,
  input: TemplatePromptInput,
) {
  const scopes = yield* resolvePrompts(template.source, base, input);
  const answers = { ...scopes.answers };
  const children = new Map<string, ResolvedTemplateApplication>();
  const instances = new Set<string>();
  if (template.kind === "local")
    for (const [id, child] of template.children) {
      const source = child.template.source;
      if (!(yield* enabled(child.step.when, scopes, `Step ${id}`))) {
        for (const question of source.questions) {
          const address = qualifyTemplateName(question.name, id);
          if (Object.hasOwn(input.explicit, address)) yield* ignoredAnswer(address);
        }
        children.set(id, { template: child.template, prefix: id, scopes: undefined });
        continue;
      }
      if (source.target === "existing")
        return yield* new TemplateTargetError({
          message: `Step ${id}: the template does not support new projects.`,
          remediation: "Choose a bundled template with target: new or either.",
        });
      const instance = child.step.instance ?? base.instance;
      if (instances.has(instance))
        return yield* new TemplateConflictError({
          path: base.destination.path,
          message: `Step ${id} uses a template instance name already in use.`,
          remediation: `Set a distinct instance on template step ${id}.`,
        });
      instances.add(instance);
      const local = yield* resolvePrompts(
        source,
        {
          ...base,
          instance,
          template: { id: source.id, version: source.version },
        },
        input,
        id,
        { answers: child.step.answers ?? {}, parentScopes: scopes },
      );
      children.set(id, { template: child.template, prefix: id, scopes: local });
      for (const [name, answer] of Object.entries(local.answers))
        answers[qualifyTemplateName(name, id)] = answer;
    }
  return { root: { template, scopes }, children, answers };
});
