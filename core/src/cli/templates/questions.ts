import { basename, resolve } from "node:path";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { CORE_VERSION } from "@lando/engine/version";
import { satisfiesRange } from "@lando/landofile/version-constraint";
import { RedactionService } from "@lando/redaction/service";
import { validateText } from "@lando/scaffold/prompt-validation";
import {
  type CompiledTemplateSource,
  type TemplateScopes,
  evaluate,
  incompatibleLandoVersion,
  invalidManifest,
  manifestAt,
  qualifyTemplateName,
  requiredTemplateStepId,
  templateRequirement,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import {
  CommandInputValidationError,
  InteractionRequiredError,
  PromptValidationError,
  type TemplateManifestError,
  TemplateTargetError,
} from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  ConfigTranslateSecretReference,
  PromptAnswer,
  type PromptBatchOptions,
  PromptChoice,
  type PromptChoiceConstraint,
  type PromptMode,
  type PromptSpec,
  type RecipePrompt,
  type TemplateQuestion,
  encodeUriComponent,
} from "@lando/sdk/schema";
import { InteractionService, SecretStore } from "@lando/sdk/services";
import { Effect, Redacted, Result, Schema, Struct } from "effect";
import { isSafePathSegment } from "../../plugins/authoring-kit/path-segment";
import {
  constraintReferencedOptions,
  constraintRuleReferencedOptions,
  evaluatePromptConstraints,
  excludedAnswerMessage,
} from "../../recipes/prompts/constraints";
import { builtInMeta } from "../built-in-command-meta";
import { InvalidCliInvocationError } from "../command-input";
import { checkedOption } from "../commands/init-option-answers";
import { LANDO_FLAGS } from "../lando-flags";
import { parseAnswerFlags, readAnswersFile } from "../prompts/answer-flags";
import { stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { TEMPLATE_CAPABILITIES } from "./capabilities";
import { type LoadedTemplate, bundledTemplate } from "./files";
import { portableTemplateInstancePattern } from "./instance-name";
import type { HiddenRecipeOption } from "./lando-recipe";
import type { TemplateProjectView } from "./project";

const reserved = new Set([
  ...Object.keys(builtInMeta("apps:create").flags ?? {}),
  ...LANDO_FLAGS.filter((flag) => flag.spelling.startsWith("--")).map((flag) => flag.spelling.slice(2)),
  "trust",
  "checksum",
  "index-url",
  "no-start",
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
const questionFlag = (question: TemplateQuestion) => {
  if (question.type === "secret") return undefined;
  const key = question.flag ?? question.name;
  return reserved.has(question.name) || reserved.has(key) ? undefined : key;
};

type NamedQuestion = Pick<TemplateQuestion, "name" | "type">;

const describeQuestion = <Q extends TemplateQuestion>(
  declaration: Q,
  prefix?: string,
  constraints?: readonly PromptChoiceConstraint[],
) => {
  const flag = prefix === undefined ? questionFlag(declaration) : undefined;
  return {
    ...Struct.pick(declaration, describedKeys),
    ...(constraints === undefined || constraints.length === 0 ? {} : { constraints }),
    address: qualifyTemplateName(declaration.name, prefix),
    ...(flag ? { flag } : {}),
  };
};

const filterDescribedConstraints = (
  constraints: readonly PromptChoiceConstraint[] | undefined,
  answerableNames: ReadonlySet<string>,
): readonly PromptChoiceConstraint[] | undefined => {
  if (constraints === undefined || constraints.length === 0) return undefined;
  const kept = constraints.filter((rule) =>
    [...constraintRuleReferencedOptions(rule.when)].every((ref) => answerableNames.has(ref)),
  );
  return kept.length === 0 ? undefined : kept;
};

export const describeQuestions = Effect.fnUntraced(function* <Q extends TemplateQuestion>(
  declarations: readonly Q[],
  recipeConstraints?: ReadonlyMap<string, readonly PromptChoiceConstraint[]>,
  recipeQuestionNames?: readonly string[],
) {
  const answerableRecipeNames = new Set(recipeQuestionNames ?? declarations.map(({ name }) => name));
  const questions = declarations.map((declaration) =>
    describeQuestion(
      declaration,
      undefined,
      filterDescribedConstraints(recipeConstraints?.get(declaration.name), answerableRecipeNames),
    ),
  );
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
  const { questions, known } = yield* describeQuestions(
    template.source.questions,
    "recipeConstraints" in template ? template.recipeConstraints : undefined,
    "recipeQuestionNames" in template ? template.recipeQuestionNames : undefined,
  );
  const mapped = new Map<string, string>();
  function describeChildren(application: LoadedTemplate, prefix?: string) {
    if (application.kind !== "local") return;
    for (const [id, child] of application.children) {
      const address = qualifyTemplateName(id, prefix);
      const mappings = child.step.answers ?? {};
      const childConstraints =
        "recipeConstraints" in child.template ? child.template.recipeConstraints : undefined;
      const childRecipeNames =
        "recipeQuestionNames" in child.template && child.template.recipeQuestionNames !== undefined
          ? child.template.recipeQuestionNames
          : child.template.source.questions.map(({ name }) => name);
      const unmappedRecipeNames = new Set(childRecipeNames.filter((name) => !Object.hasOwn(mappings, name)));
      for (const name of Object.keys(mappings)) mapped.set(qualifyTemplateName(name, address), address);
      for (const question of child.template.source.questions)
        if (!Object.hasOwn(mappings, question.name))
          questions.push(
            describeQuestion(
              question,
              address,
              filterDescribedConstraints(childConstraints?.get(question.name), unmappedRecipeNames),
            ),
          );
      describeChildren(child.template, address);
    }
  }
  describeChildren(template);
  return { questions, known, mapped };
});

export type TemplateCommandId = "apps:create" | "meta:templates:describe" | "meta:templates:validate";

export const templateUsageError = (commandId: TemplateCommandId, message: string, remediation?: string) =>
  new InvalidCliInvocationError({
    commandId,
    message,
    remediation: remediation ?? "Run lando create <template> --describe to check question names and flags.",
  });

export const bindTemplateTokens = Effect.fnUntraced(function* (
  known: ReadonlyMap<string, NamedQuestion>,
  tokens: readonly string[],
  commandId: TemplateCommandId,
) {
  const usage = (message: string) => templateUsageError(commandId, message);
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

/** Parse repeated `--answer key=value` flags. Malformed or duplicated answers are refused. */
export const inlineTemplateAnswers = (
  flags: Readonly<Record<string, unknown>>,
  commandId: TemplateCommandId,
) => {
  const pairs = stringArrayFlag(flags, "answer");
  const supplied = parseAnswerFlags(pairs);
  if (Object.keys(supplied).length !== pairs.length)
    return Effect.fail(
      new CommandInputValidationError({
        target: commandId,
        kind: "flag",
        field: "answer",
        reason: "invalid",
        message: "Invalid or duplicate template answer.",
        remediation: "Pass each answer once as --answer key=value.",
      }),
    );
  return Effect.succeed(supplied);
};

/** Read the `--answers <file>` JSON object of string answers. */
export const templateAnswersFile = Effect.fnUntraced(function* (
  flags: Readonly<Record<string, unknown>>,
  cwd: string,
  commandId: TemplateCommandId,
) {
  const file = stringFlag(flags, "answers");
  if (file === undefined) return {};
  return yield* Effect.tryPromise({
    try: () => readAnswersFile(resolve(cwd, file)),
    catch: () => templateUsageError(commandId, "Expected a JSON file of string answers."),
  });
});

const templateProjectNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u;

export const projectName = (flags: Readonly<Record<string, unknown>>) => {
  const name = stringFlag(flags, "name");
  if (name !== undefined && !templateProjectNamePattern.test(name))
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

export const secretAnswerFlag = (address: string) => `--answer '${address}=\${secret:NAME}'`;

const invalidSecretAnswer = (address: string, issue: string) =>
  new PromptValidationError({
    message: `Refused the answer to secret question ${address}. ${issue}.`,
    promptName: address,
    promptType: "secret",
    issue,
    remediation: `Store the value as a Lando secret and pass its reference with ${secretAnswerFlag(address)}, or answer the masked prompt.`,
  });

/** The secret store ID that a whole `${secret:ID}` reference names. */
const secretReferenceId = (answer: unknown) =>
  typeof answer === "string" &&
  Schema.is(ConfigTranslateSecretReference)({ disposition: "secret-store", reference: answer })
    ? answer.slice("${secret:".length, -1)
    : undefined;

const registerSecret = Effect.fnUntraced(function* (value: string) {
  yield* (yield* RedactionService).registerValues([value, encodeUriComponent(value)]);
});

/** Supplied secret answers must be references. A refused literal is masked in every later output. */
export const checkSecretAnswer = Effect.fnUntraced(function* (address: string, answer: PromptAnswer) {
  if (secretReferenceId(answer) !== undefined) return;
  for (const literal of Array.isArray(answer) ? answer : [answer])
    if (typeof literal === "string" && literal !== "") yield* registerSecret(literal);
  return yield* invalidSecretAnswer(
    address,
    "Only a stored-secret reference is accepted, not a literal value",
  );
});

const secretIssue = ({ message, minLength, maxLength, pattern }: NonNullable<TemplateQuestion["validate"]>) =>
  message ??
  `The value must ${[
    ...(minLength === undefined ? [] : [`contain at least ${minLength} character(s)`]),
    ...(maxLength === undefined ? [] : [`contain at most ${maxLength} character(s)`]),
    ...(pattern === undefined ? [] : [`match ${pattern}`]),
  ].join(" and ")}`;

/** The masked prompt also accepts a reference, so its check admits one before the author's own rules. */
const secretPromptValidation = (validate: TemplateQuestion["validate"]): PromptSpec["validate"] => {
  if (validate === undefined) return undefined;
  const { minLength, maxLength, pattern, optional } = validate;
  const omission = optional === undefined ? {} : { optional };
  if (minLength === undefined && maxLength === undefined && pattern === undefined) return omission;
  const length = `(?=[\\s\\S]{${Math.max(0, minLength ?? 0)},${maxLength ?? ""}}$)`;
  return {
    ...omission,
    pattern: `^(?:\\$\\{secret:[^}]+\\}$|${length}(?=[\\s\\S]*?(?:${pattern ?? ""})))`,
    message: secretIssue(validate),
  };
};

/** Resolve a typed or supplied secret answer once, and mask it before anything else can read it. */
const resolveSecretAnswer = Effect.fnUntraced(function* (
  question: TemplateQuestion,
  address: string,
  answer: string,
) {
  const id = secretReferenceId(answer);
  const value = id === undefined ? answer : yield* (yield* SecretStore).get(id);
  if (value === "") return yield* invalidSecretAnswer(address, "The secret is empty");
  yield* registerSecret(value);
  const checked = validateText(question, value);
  if (!checked.ok) return yield* invalidSecretAnswer(address, secretIssue(question.validate ?? {}));
  return Redacted.make(value);
});

function invalidAnswer(
  error: Pick<PromptValidationError, "issue" | "promptType">,
  question: TemplateQuestion,
  value: unknown,
  destination: string,
  address: string,
  source: "mapped" | "skipped" | "input",
) {
  if (question.type === "secret") return invalidSecretAnswer(address, error.issue);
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
  secret: "string",
} as const;

const mappingValidation = (question: TemplateQuestion) => {
  const valueType =
    question.validate?.valueType ?? (question.type === "path" ? undefined : mappedValueTypes[question.type]);
  return valueType === undefined ? question.validate : { ...question.validate, valueType };
};

/** Answers and interaction settings shared by every question in one run. */
export interface TemplatePromptInput {
  readonly explicit: Readonly<Record<string, PromptAnswer>>;
  readonly mode: PromptMode;
  readonly yes: boolean;
  /** Stand in for secret answers instead of asking for them or reading the secret store. */
  readonly preview: boolean;
  readonly editorCwd?: string;
}

/** Secret answers by question name. They never join the answer scopes; only secret files read them. */
type TemplateSecrets = Readonly<Record<string, Redacted.Redacted<string>>>;

const previewSecret = Redacted.make("preview");

interface PromptSource {
  readonly source: CompiledTemplateSource;
  readonly defaults: "expression" | "literal";
  readonly skippedRecipe?: SkippedRecipe;
  readonly recipeQuestionNames?: readonly string[];
  readonly recipeConstraints?: ReadonlyMap<string, readonly PromptChoiceConstraint[]>;
  readonly recipeInitialResolved?: Readonly<Record<string, PromptAnswer>>;
  readonly recipeHiddenOptions?: readonly HiddenRecipeOption[];
}

/** Recipe questions this run doesn't ask, and the options the project chose if it uses the same recipe. */
interface SkippedRecipe {
  readonly questions: ReadonlySet<string>;
  readonly options: Readonly<Record<string, unknown>>;
}

interface PendingPrompt {
  readonly spec: PromptSpec;
  readonly declaration: TemplateQuestion;
  readonly value: unknown;
  readonly origin: "mapped" | "skipped" | "input";
}

const resolvePrompts = Effect.fnUntraced(function* (
  {
    source,
    defaults,
    skippedRecipe,
    recipeQuestionNames,
    recipeConstraints,
    recipeInitialResolved,
    recipeHiddenOptions,
  }: PromptSource,
  base: Omit<TemplateScopes, "answers" | "values">,
  input: TemplatePromptInput,
  prefix?: string,
  mapped?: MappedAnswers,
) {
  const interaction = yield* InteractionService;
  const interactiveMode =
    input.mode !== "non-interactive" && !input.yes && (yield* interaction.isInteractive);
  const answers: Record<string, PromptAnswer> = {};
  const explicitAnswers = new Set<string>();
  const deferredMappedDependents = new Set<string>();
  const recipeQuestionSet = recipeQuestionNames === undefined ? undefined : new Set(recipeQuestionNames);
  const hiddenOptionNames = new Set((recipeHiddenOptions ?? []).map(({ name }) => name));
  const shadowedSeedNames = new Set(
    Object.keys(recipeInitialResolved ?? {}).filter(
      (name) =>
        (recipeQuestionSet === undefined || !recipeQuestionSet.has(name)) &&
        source.questions.some((question) => question.name === name),
    ),
  );
  const values: Record<string, unknown> = {};
  const secrets: Record<string, Redacted.Redacted<string>> = {};
  const scopes = { ...base, answers, values };
  const stringExplicit = Object.fromEntries(
    Object.entries(input.explicit).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const promptFailure = (pending: readonly PendingPrompt[]) =>
    mapFailures((error: Effect.Error<ReturnType<typeof interaction.promptAll>>) => {
      const failed =
        "promptName" in error ? pending.find(({ spec }) => spec.name === error.promptName) : undefined;
      if (failed === undefined) return error;
      if (error._tag === "PromptValidationError")
        return invalidAnswer(
          error,
          failed.declaration,
          failed.value,
          base.destination.name,
          failed.spec.name,
          failed.origin,
        );
      if (error._tag === "InteractionRequiredError")
        return new InteractionRequiredError({
          message: `Missing required answer for prompt "${failed.spec.name}".`,
          promptName: failed.spec.name,
          remediation: `Supply a template answer with ${
            failed.declaration.type === "secret"
              ? secretAnswerFlag(failed.spec.name)
              : `--answer ${failed.spec.name}=<value>`
          } or run interactively.`,
        });
      return error;
    });
  const record = Effect.fnUntraced(function* (
    pending: readonly PendingPrompt[],
    result: Readonly<Record<string, PromptAnswer>>,
  ) {
    for (const { spec, declaration } of pending) {
      const answer = Object.hasOwn(result, spec.name) ? result[spec.name] : undefined;
      if (answer === undefined) continue;
      if (declaration.type === "secret")
        secrets[declaration.name] = yield* resolveSecretAnswer(declaration, spec.name, String(answer));
      else answers[declaration.name] = answer;
    }
  });
  // Consecutive questions that read no earlier answer share one prompt call, so back navigation spans them.
  let batch: PendingPrompt[] = [];
  const mergedPriorAnswers = (): Readonly<Record<string, PromptAnswer>> => {
    const prior: Record<string, PromptAnswer> = {};
    for (const [name, value] of Object.entries(answers)) {
      if (recipeQuestionSet === undefined || recipeQuestionSet.has(name)) prior[name] = value;
    }
    for (const [name, value] of Object.entries(recipeInitialResolved ?? {})) {
      if (!Object.hasOwn(prior, name)) prior[name] = value;
    }
    return prior;
  };
  const resolveHiddenRecipeOptions = Effect.fnUntraced(function* () {
    const resolved: Record<string, PromptAnswer> = { ...mergedPriorAnswers() };
    const unresolvedHidden = new Set<string>();
    for (const hidden of recipeHiddenOptions ?? []) {
      if (hidden.kind === "unresolved") {
        unresolvedHidden.add(hidden.name);
        continue;
      }
      if (hidden.kind === "expression") {
        const evaluated = yield* Effect.result(evaluate(hidden.expression, scopes));
        if (Result.isFailure(evaluated)) {
          unresolvedHidden.add(hidden.name);
          continue;
        }
        const checked = checkedOption(hidden.descriptor, evaluated.success, "answer");
        if (checked !== undefined) resolved[hidden.name] = checked;
        else unresolvedHidden.add(hidden.name);
        continue;
      }
      const refs = [...constraintReferencedOptions(hidden.prompt)];
      if (refs.some((ref) => unresolvedHidden.has(ref))) {
        unresolvedHidden.add(hidden.name);
        continue;
      }
      const evaluated = evaluatePromptConstraints(hidden.prompt, resolved);
      if (evaluated.kind === "ok") {
        if (evaluated.prompt.default !== undefined) resolved[hidden.name] = evaluated.prompt.default;
        else if (hidden.prompt.validate?.optional !== true) unresolvedHidden.add(hidden.name);
      } else {
        unresolvedHidden.add(hidden.name);
      }
    }
    return { resolved, unresolvedHidden };
  });
  const withPriorAnswers = (
    batchOptions: PromptBatchOptions,
    prior: Readonly<Record<string, PromptAnswer>> = mergedPriorAnswers(),
  ): PromptBatchOptions =>
    Object.keys(prior).length === 0
      ? batchOptions
      : ({ ...batchOptions, initialResolved: prior } as PromptBatchOptions);
  const flush = Effect.fnUntraced(function* () {
    const pending = batch;
    batch = [];
    if (pending.length === 0) return;
    const baseOptions: PromptBatchOptions = {
      mode: input.mode,
      yes: input.yes,
      answers: stringExplicit,
      cwd: base.destination.path,
    };
    const hasConstraints = pending.some(
      ({ spec }) => spec.constraints !== undefined && spec.constraints.length > 0,
    );
    const result = yield* interaction
      .promptAll(
        pending.map(({ spec }) => spec),
        hasConstraints ? withPriorAnswers(baseOptions) : baseOptions,
      )
      .pipe(promptFailure(pending));
    yield* record(pending, result);
  });
  const evaluateDefault = (initial: TemplateQuestion["default"], address: string) =>
    typeof initial === "string" && defaults === "expression"
      ? evaluateAt(initial, scopes, `Question ${address} default`)
      : Effect.succeed(initial);
  for (const [index, batchValues] of source.valueBatches.entries()) {
    if (batchValues.size > 0) yield* flush();
    for (const [name, expression] of batchValues)
      values[name] = yield* evaluateAt(expression, scopes, `Value ${qualifyTemplateName(name, prefix)}`);
    const declaration = source.questions[index];
    if (declaration === undefined) break;
    const { when, choicesFrom, default: initial, flag: _, ...question } = declaration;
    const address = qualifyTemplateName(question.name, prefix);
    if (skippedRecipe?.questions.has(question.name)) {
      if (Object.hasOwn(input.explicit, address)) yield* ignoredAnswer(address);
      // The template may still read the answer, so it gets the one the project's Landofile stands for.
      let value = skippedRecipe.options[question.name];
      if (value === undefined) {
        yield* flush();
        value = yield* evaluateDefault(initial, address);
      }
      if (Schema.is(PromptAnswer)(value)) answers[question.name] = value;
      continue;
    }
    if (question.type === "secret") {
      const supplied = Object.hasOwn(input.explicit, address) ? input.explicit[address] : undefined;
      if (when !== undefined) yield* flush();
      if (!(yield* enabled(when, scopes, `Question ${address}`))) {
        if (supplied !== undefined) yield* ignoredAnswer(address);
        continue;
      }
      if (supplied !== undefined) yield* checkSecretAnswer(address, supplied);
      if (input.preview) secrets[question.name] = previewSecret;
      else if (typeof supplied === "string")
        secrets[question.name] = yield* resolveSecretAnswer(declaration, address, supplied);
      else {
        const { validate, ...asked } = question;
        const validation = secretPromptValidation(validate);
        batch.push({
          spec: {
            ...asked,
            name: address,
            message: prefix === undefined ? question.message : `${question.message} (${address})`,
            ...(validation === undefined ? {} : { validate: validation }),
          },
          declaration,
          value: undefined,
          origin: "input",
        });
      }
      continue;
    }
    const mapping =
      mapped && Object.hasOwn(mapped.answers, question.name) ? mapped.answers[question.name] : undefined;
    const explicit = Object.hasOwn(input.explicit, address) ? input.explicit[address] : undefined;
    const typedExplicit = explicit !== undefined && typeof explicit !== "string" ? explicit : undefined;
    const specConstraints = recipeConstraints?.get(question.name);
    const hasHiddenConstraintDep =
      specConstraints?.some((rule) =>
        [...constraintRuleReferencedOptions(rule.when)].some(
          (ref) =>
            hiddenOptionNames.has(ref) || shadowedSeedNames.has(ref) || deferredMappedDependents.has(ref),
        ),
      ) === true;
    const independent =
      when === undefined &&
      choicesFrom === undefined &&
      (prefix === undefined || specConstraints === undefined) &&
      !hasHiddenConstraintDep &&
      question.type !== "editor" &&
      mapping === undefined &&
      typedExplicit === undefined &&
      (typeof initial !== "string" || defaults === "literal" || !initial.includes("{{"));
    if (independent) {
      const value = yield* evaluateDefault(initial, address);
      if (value !== undefined && !Schema.is(PromptAnswer)(value))
        return yield* Effect.fail(invalidManifest(`Invalid default or choices for ${address}.`));
      if (Object.hasOwn(input.explicit, address) || interactiveMode) explicitAnswers.add(question.name);
      batch.push({
        spec: {
          ...question,
          name: address,
          message: prefix === undefined ? question.message : `${question.message} (${address})`,
          ...(value === undefined ? {} : { default: value }),
          ...(specConstraints === undefined ? {} : { constraints: specConstraints }),
        },
        declaration,
        value,
        origin: "input",
      });
      continue;
    }
    yield* flush();
    const ask = yield* enabled(when, scopes, `Question ${address}`);
    const usingMapping = ask && mapping !== undefined;
    const usingTypedExplicit = ask && !usingMapping && typedExplicit !== undefined;
    const suppliedTyped = usingMapping || usingTypedExplicit;
    const acceptingInput = ask && !suppliedTyped;
    if (!ask && (Object.hasOwn(input.explicit, address) || mapping !== undefined))
      yield* ignoredAnswer(address);
    if (!ask && initial === undefined) continue;
    let value: unknown;
    if (usingMapping && mapped !== undefined) {
      value =
        typeof mapping === "string"
          ? yield* evaluateAt(mapping, mapped.parentScopes, `Mapped answer ${address}`)
          : mapping;
    } else if (usingTypedExplicit) {
      value = typedExplicit;
    } else if (!(acceptingInput && Object.hasOwn(input.explicit, address))) {
      value = yield* evaluateDefault(initial, address);
    }
    const listed =
      choicesFrom === undefined
        ? question.choices
        : yield* evaluateAt(choicesFrom, scopes, `Question ${address} choices`);
    // A null list means the choices are unknown, so a select takes free text instead.
    const freeText = question.type === "select" && listed === null;
    const choices = freeText ? undefined : listed;
    if (usingMapping && !Schema.is(PromptAnswer)(value))
      return yield* invalidManifest(`Mapped answer ${address} must produce a scalar or a list of scalars.`);
    if (
      (value !== undefined && !Schema.is(PromptAnswer)(value)) ||
      (choices !== undefined && !Schema.is(Schema.Array(PromptChoice))(choices))
    )
      return yield* Effect.fail(invalidManifest(`Invalid default or choices for ${address}.`));
    const validation = suppliedTyped && !freeText ? mappingValidation(declaration) : question.validate;
    if (
      suppliedTyped &&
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
        usingMapping ? "mapped" : "input",
      );
    let constraintScope: Readonly<Record<string, PromptAnswer>> = mergedPriorAnswers();
    let activeConstraints: readonly PromptChoiceConstraint[] | undefined = specConstraints;
    if (specConstraints !== undefined && specConstraints.length > 0) {
      const hidden =
        recipeHiddenOptions !== undefined && recipeHiddenOptions.length > 0
          ? yield* resolveHiddenRecipeOptions()
          : { resolved: constraintScope, unresolvedHidden: new Set<string>() };
      constraintScope = hidden.resolved;
      const blockedRefs = new Set([...hidden.unresolvedHidden, ...deferredMappedDependents]);
      if (blockedRefs.size > 0) {
        const applicable = specConstraints.filter(
          (rule) => ![...constraintRuleReferencedOptions(rule.when)].some((ref) => blockedRefs.has(ref)),
        );
        if (applicable.length < specConstraints.length) deferredMappedDependents.add(question.name);
        activeConstraints = applicable.length > 0 ? applicable : undefined;
      }
    }
    if (suppliedTyped && activeConstraints !== undefined && activeConstraints.length > 0) {
      const constraintPrompt: RecipePrompt = {
        ...question,
        name: address,
        ...(choices === undefined ? {} : { choices }),
        constraints: activeConstraints,
      };
      const evaluated = evaluatePromptConstraints(constraintPrompt, constraintScope);
      if (evaluated.kind === "empty") {
        return yield* invalidAnswer(
          { promptType: question.type, issue: "No choices remain compatible with earlier answers." },
          declaration,
          value,
          base.destination.name,
          address,
          usingMapping ? "mapped" : "input",
        );
      }
      if (evaluated.kind === "invalid") {
        return yield* invalidAnswer(
          { promptType: question.type, issue: evaluated.message },
          declaration,
          value,
          base.destination.name,
          address,
          usingMapping ? "mapped" : "input",
        );
      }
      if (value !== undefined && Schema.is(PromptAnswer)(value)) {
        const issue = excludedAnswerMessage(value, evaluated.excluded);
        if (issue !== undefined) {
          return yield* invalidAnswer(
            { promptType: question.type, issue },
            declaration,
            value,
            base.destination.name,
            address,
            usingMapping ? "mapped" : "input",
          );
        }
      }
    }
    if (suppliedTyped || Object.hasOwn(input.explicit, address) || (acceptingInput && interactiveMode)) {
      explicitAnswers.add(question.name);
    }
    const canOfferEditor =
      question.type === "editor" &&
      acceptingInput &&
      !Object.hasOwn(input.explicit, address) &&
      input.mode !== "non-interactive" &&
      input.editorCwd !== undefined &&
      process.stdin.isTTY === true &&
      process.stderr.isTTY === true &&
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
    const pending: PendingPrompt = {
      spec: {
        ...question,
        type: freeText || (question.type === "editor" && !useEditor) ? "text" : question.type,
        name: address,
        message: prefix === undefined ? message : `${message} (${address})`,
        ...(validation === undefined ? {} : { validate: validation }),
        ...(value === undefined ? {} : { default: value }),
        ...(choices === undefined ? {} : { choices }),
        ...(!suppliedTyped && activeConstraints !== undefined ? { constraints: activeConstraints } : {}),
      },
      declaration,
      value,
      origin: usingMapping ? "mapped" : ask ? "input" : "skipped",
    };
    const standaloneOptions: PromptBatchOptions = {
      mode: acceptingInput ? input.mode : "non-interactive",
      yes: canOfferEditor ? false : input.yes,
      answers: acceptingInput ? stringExplicit : {},
      cwd: useEditor ? (input.editorCwd ?? base.destination.path) : base.destination.path,
    };
    const result = yield* interaction
      .promptAll(
        [pending.spec],
        pending.spec.constraints !== undefined && pending.spec.constraints.length > 0
          ? withPriorAnswers(standaloneOptions, constraintScope)
          : standaloneOptions,
      )
      .pipe(promptFailure([pending]));
    yield* record([pending], result);
  }
  yield* flush();
  return { scopes, secrets, explicitAnswers, deferredMappedDependents };
});

/** The answers to report. Nobody gave the ones that stand in for skipped recipe questions. */
const askedAnswers = (
  { answers }: { readonly answers: Readonly<Record<string, PromptAnswer>> },
  skipped: SkippedRecipe | undefined,
) => Object.fromEntries(Object.entries(answers).filter(([name]) => skipped?.questions.has(name) !== true));

/** Inactive applications retain their declarations and prefix, but have no scope. */
export interface ResolvedTemplateApplication {
  readonly template: LoadedTemplate;
  readonly prefix?: string;
  readonly outputPrefix?: string;
  readonly scopes: TemplateScopes | undefined;
  readonly secrets: TemplateSecrets;
  readonly explicitAnswers?: ReadonlySet<string>;
  readonly deferredMappedDependents?: ReadonlySet<string>;
}

const skippedRecipeIn = Effect.fnUntraced(function* (
  template: LoadedTemplate,
  scopes: Pick<TemplateScopes, "project" | "projectHelpers">,
): Effect.fn.Return<SkippedRecipe | undefined, TemplateManifestError> {
  if (!("recipeQuestionNames" in template) || !template.recipeQuestionNames?.length) return undefined;
  const recipe = yield* evaluate(
    "{{ landofileReadable() ? default(project.landofile.recipe, null) : null }}",
    scopes,
  );
  return {
    questions: new Set(template.recipeQuestionNames),
    options:
      isPlainRecord(recipe) && recipe.id === template.recipe?.manifest.id && isPlainRecord(recipe.options)
        ? recipe.options
        : {},
  };
});

/**
 * The instance of every step that applies a template, including steps this run skips. A name the user
 * types when asked is known only once its step runs.
 */
const stepInstances = (template: LoadedTemplate, instance: string): readonly string[] =>
  template.kind === "local"
    ? [...template.children.values()].flatMap(({ step, template: child }) => {
        const name = suggestedInstance(step, instance);
        return [name, ...stepInstances(child, name)];
      })
    : [];

const suggestedInstance = (
  { instance, path }: { readonly instance?: string; readonly path?: string },
  parent: string,
) => instance ?? (path === undefined ? parent : basename(path));

/** Every instance one run of a template owns. The project it reads leaves out their fragments. */
export const ownedInstances = (template: LoadedTemplate, instance: string): readonly string[] => [
  instance,
  ...stepInstances(template, instance),
];

export const resolveTemplatePrompts = Effect.fnUntraced(function* (
  template: LoadedTemplate,
  base: Omit<TemplateScopes, "answers" | "values">,
  input: TemplatePromptInput,
  options?: {
    readonly rootOutputPrefix?: string;
    readonly skipRecipeQuestions?: boolean;
    readonly project?: TemplateProjectView;
  },
) {
  const skipRecipe = options?.skipRecipeQuestions === true;
  const skipped = skipRecipe ? yield* skippedRecipeIn(template, base) : undefined;
  const { scopes, secrets, explicitAnswers, deferredMappedDependents } = yield* resolvePrompts(
    {
      source: template.source,
      defaults: TEMPLATE_CAPABILITIES[template.kind].defaults,
      ...(skipped === undefined ? {} : { skippedRecipe: skipped }),
      ...("recipeQuestionNames" in template && template.recipeQuestionNames !== undefined
        ? { recipeQuestionNames: template.recipeQuestionNames }
        : {}),
      ...("recipeConstraints" in template && template.recipeConstraints !== undefined
        ? { recipeConstraints: template.recipeConstraints }
        : {}),
      ...("recipeInitialResolved" in template && template.recipeInitialResolved !== undefined
        ? { recipeInitialResolved: template.recipeInitialResolved }
        : {}),
      ...("recipeHiddenOptions" in template && template.recipeHiddenOptions !== undefined
        ? { recipeHiddenOptions: template.recipeHiddenOptions }
        : {}),
    },
    base,
    input,
  );
  const answers = askedAnswers(scopes, skipped);
  const children = new Map<string, ResolvedTemplateApplication>();
  const root = {
    template,
    scopes,
    secrets,
    explicitAnswers,
    deferredMappedDependents,
    ...(options?.rootOutputPrefix === undefined ? {} : { outputPrefix: options.rootOutputPrefix }),
  };
  const pending: ResolvedTemplateApplication[] = [root];
  const owned = [...ownedInstances(template, base.instance)];
  for (const parent of pending) {
    if (parent.template.kind !== "local") continue;
    for (const [id, child] of parent.template.children) {
      const address = qualifyTemplateName(id, parent.prefix);
      const source = child.template.source;
      const required =
        parent.template.source.requires?.templates?.some(
          (locator, index) =>
            locator === child.step.template && id === requiredTemplateStepId(locator, index),
        ) === true;
      const parentScopes = parent.scopes;
      const suggested = suggestedInstance(child.step, parentScopes?.instance ?? base.instance);
      // Whether to apply a template can depend on the project having it, so these see its own fragment.
      const own = owned.indexOf(suggested);
      const conditions = parentScopes && {
        ...parentScopes,
        ...options?.project?.(...owned.filter((_, index) => index !== own)),
      };
      const detected =
        conditions !== undefined &&
        required &&
        source.detect !== undefined &&
        (yield* enabled(source.detect, conditions, `detect ${source.id}`));
      if (
        parentScopes === undefined ||
        conditions === undefined ||
        detected ||
        !(yield* enabled(child.step.when, conditions, `Step ${address}`))
      ) {
        for (const question of source.questions) {
          const questionAddress = qualifyTemplateName(question.name, address);
          if (Object.hasOwn(input.explicit, questionAddress)) yield* ignoredAnswer(questionAddress);
        }
        const inactive = { template: child.template, prefix: address, scopes: undefined, secrets: {} };
        children.set(address, inactive);
        pending.push(inactive);
        continue;
      }
      if (source.requires?.lando && !satisfiesRange(CORE_VERSION, source.requires.lando))
        return yield* incompatibleLandoVersion(source.requires.lando, CORE_VERSION);
      if (base.mode === "new" ? source.target === "existing" : source.target === "new")
        return yield* new TemplateTargetError({
          message: `Step ${address}: the template does not support this project mode.`,
          remediation: "Choose a template whose target matches this invocation.",
        });
      const path = child.step.path;
      if (path !== undefined && !path.split("/").every(isSafePathSegment))
        return yield* invalidManifest(`Step ${address}: path must stay within the project.`);
      const outputPrefix = [parent.outputPrefix, path].filter(Boolean).join("/") || undefined;
      const destination =
        path === undefined
          ? parentScopes.destination
          : {
              name: basename(path),
              path: resolve(parentScopes.destination.path, path),
            };
      const interaction = yield* InteractionService;
      const instance =
        child.step.instance ??
        (input.mode !== "non-interactive" && !input.yes && (yield* interaction.isInteractive)
          ? yield* interaction.prompt({
              name: `${address}.instance`,
              type: "text",
              message: `Name the instance for template step ${address}`,
              default: suggested,
              validate: {
                pattern: portableTemplateInstancePattern.source,
                message: "Enter an instance name that is a portable file name.",
              },
            })
          : suggested);
      if (typeof instance !== "string")
        return yield* invalidManifest(`Step ${address}: expected a template instance name.`);
      if (!owned.includes(instance)) owned.push(instance);
      const childBase = { ...base, ...options?.project?.(...owned) };
      const childSkipped = skipRecipe ? yield* skippedRecipeIn(child.template, childBase) : undefined;
      const local = yield* resolvePrompts(
        {
          source,
          defaults: TEMPLATE_CAPABILITIES[child.template.kind].defaults,
          ...(childSkipped === undefined ? {} : { skippedRecipe: childSkipped }),
          ...("recipeQuestionNames" in child.template && child.template.recipeQuestionNames !== undefined
            ? { recipeQuestionNames: child.template.recipeQuestionNames }
            : {}),
          ...("recipeConstraints" in child.template && child.template.recipeConstraints !== undefined
            ? { recipeConstraints: child.template.recipeConstraints }
            : {}),
          ...("recipeInitialResolved" in child.template && child.template.recipeInitialResolved !== undefined
            ? { recipeInitialResolved: child.template.recipeInitialResolved }
            : {}),
          ...("recipeHiddenOptions" in child.template && child.template.recipeHiddenOptions !== undefined
            ? { recipeHiddenOptions: child.template.recipeHiddenOptions }
            : {}),
        },
        {
          ...childBase,
          instance,
          destination,
          template: { id: source.id, version: source.version },
        },
        input,
        address,
        { answers: child.step.answers ?? {}, parentScopes },
      );
      const application = {
        template: child.template,
        prefix: address,
        scopes: local.scopes,
        secrets: local.secrets,
        explicitAnswers: local.explicitAnswers,
        deferredMappedDependents: local.deferredMappedDependents,
        ...(outputPrefix === undefined ? {} : { outputPrefix }),
      };
      children.set(address, application);
      pending.push(application);
      for (const [name, answer] of Object.entries(askedAnswers(local.scopes, childSkipped)))
        answers[qualifyTemplateName(name, address)] = answer;
    }
  }
  const selected = [
    template,
    ...[...children.values()].flatMap((child) => (child.scopes === undefined ? [] : [child.template])),
  ];
  for (const application of selected) {
    for (const incompatible of application.source.conflicts ?? []) {
      const conflictSource =
        application.kind === "local"
          ? application.conflicts?.get(incompatible)
          : yield* bundledTemplate(incompatible);
      if (conflictSource === undefined)
        return yield* invalidManifest(`No template is named ${incompatible} in conflicts.`);
      const found = selected.some((candidate) =>
        conflictSource.kind === "local"
          ? candidate.kind === "local" && candidate.root === conflictSource.root
          : candidate.kind === "bundled" && candidate.source.id === conflictSource.source.id,
      );
      const detection = conflictSource.source.detect;
      if (found || (detection !== undefined && (yield* enabled(detection, scopes, `detect ${incompatible}`))))
        return yield* templateRequirement(
          `Template ${application.source.id} conflicts with ${incompatible}.`,
          "Choose templates that can be applied to the same project.",
        );
    }
  }
  return { root, children, answers };
});
