import {
  LandofileExpressionEvalError,
  TemplateManifestError,
  TemplateRequirementError,
} from "@lando/sdk/errors";
import {
  type ExpressionContext,
  type ExpressionHelperOverride,
  type ExpressionNode,
  evaluateExpressionEither,
  evaluateTemplateEither,
  expressionScopeMembers,
  expressionTouchesOnlyScopes,
  parseExpressionEither,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import {
  TemplateQuestion,
  TemplateSource,
  type ValidationIssue,
  type ValidationIssuePath,
  formatValidationIssueLine,
  validationIssuesFromSchemaIssue,
} from "@lando/sdk/schema";
import {
  PLAIN_YAML_POLICY,
  type YamlDocument,
  type YamlNode,
  YamlReadError,
  numberText,
  readYamlDocument,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";
import { Effect, Result, Schema } from "effect";
import { normalizeFileMessageDeclarations } from "./file-message-declarations.ts";
import { describeManifestYamlProblem } from "./manifest-yaml.ts";
import { mergeExpressions } from "./merge-expressions.ts";
import { assignMergeSteps } from "./merge-step-assignment.ts";

/** Only the host's contained project reader constructs diagnostics of this type. */
export class TemplateProjectReadError extends LandofileExpressionEvalError {}

const manifestRemediation = "Check the local template and run lando templates:validate again.";

export const invalidManifest = (issue: string) =>
  new TemplateManifestError({
    message: `Invalid template.yml. ${issue}`,
    issues: [{ path: [], message: issue }],
    remediation: manifestRemediation,
  });

/** Keep each schema issue's location; only the headline is flattened into text. */
const invalidManifestIssues = (first: ValidationIssue, others: readonly ValidationIssue[]) =>
  new TemplateManifestError({
    message: `Invalid template.yml. ${formatValidationIssueLine(first)}`,
    issues: [first, ...others],
    remediation: manifestRemediation,
  });

export const incompatibleLandoVersion = (range: string, running: string) =>
  new TemplateRequirementError({
    message: `This template requires Lando ${range}; you are running ${running}.`,
    remediation: "Use a Lando version that satisfies this requirement or choose a different template.",
  });

export const templateRequirement = (message: string, remediation: string) =>
  new TemplateRequirementError({ message, remediation });

/**
 * Name the location in the headline and in every issue, so an issue from a nested template is not read as
 * the root's. Each path is kept, nested under `at` when the location is a path in the same manifest.
 */
export const manifestAt = (location: string, error: TemplateManifestError, at: ValidationIssuePath = []) => {
  const [first = { path: [], message: "Invalid declaration." }] = error.issues;
  const issues = (error.issues.length === 0 ? [first] : error.issues).map((issue) => ({
    ...issue,
    path: [...at, ...issue.path],
    message: `${location}: ${issue.message}`,
  }));
  return new TemplateManifestError({
    message: `Invalid template.yml. ${location}: ${formatValidationIssueLine(first)}`,
    issues,
    remediation: manifestRemediation,
  });
};

export type TemplateScopes = {
  readonly host: { readonly os: string; readonly arch: string };
  readonly template: { readonly id: string; readonly version: string };
  readonly destination: { readonly name: string; readonly path: string };
  readonly instance: string;
  readonly mode: "new" | "add";
  readonly project: Readonly<Record<string, unknown>>;
  readonly projectHelpers?: Readonly<Record<string, ExpressionHelperOverride>>;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly values: Readonly<Record<string, unknown>>;
};

const projectHelpers = new Set([
  "fs.exists",
  "fs.isFile",
  "fs.isDir",
  "glob",
  "load",
  "text",
  "landofileReadable",
]);

const parse = (source: string) => {
  const ast = parseExpressionEither(source, { filePath: "template.yml", bareShellParameters: "preserve" });
  if (
    Result.isFailure(ast) ||
    !expressionTouchesOnlyScopes(
      ast.success,
      ["host", "template", "destination", "instance", "mode", "project", "answers", "values"],
      projectHelpers,
    )
  )
    return Result.fail(invalidManifest("An expression is invalid or uses an unavailable scope."));
  return Result.succeed(ast.success);
};
export const evaluate = (
  source: string,
  scopes: Partial<TemplateScopes>,
): Effect.Effect<unknown, TemplateManifestError> => {
  const parsed = parse(source);
  if (Result.isFailure(parsed)) return Effect.fail(parsed.failure);
  const { projectHelpers, ...context } = scopes;
  const value = evaluateTemplateEither(parsed.success, context, { helperOverrides: projectHelpers });
  return Result.isSuccess(value)
    ? Effect.succeed(value.success)
    : Effect.fail(
        invalidManifest(
          value.failure instanceof TemplateProjectReadError
            ? value.failure.message
            : "Could not evaluate a template expression. Check the question order and referenced names.",
        ),
      );
};

export const secretQuestionNames = (questions: readonly TemplateQuestion[]): ReadonlySet<string> =>
  new Set(questions.flatMap(({ name, type }) => (type === "secret" ? [name] : [])));

const secretAnswerIssue = (name: string) =>
  `Question ${name} is secret. Only files marked secret: true in rules can read its answer.`;

/** Refuse a manifest expression that names a secret answer. Unparseable text is left to its own reader. */
export const refuseSecretAnswers = (expression: string, secrets: ReadonlySet<string>) => {
  if (secrets.size === 0 || !expression.includes("{{")) return Result.succeed(undefined);
  const ast = parseLandofileValueEither(expression, { filePath: "template.yml" });
  if (Result.isFailure(ast)) return Result.succeed(undefined);
  for (const name of expressionScopeMembers(ast.success, "answers").members)
    if (secrets.has(name)) return Result.fail(invalidManifest(secretAnswerIssue(name)));
  return Result.succeed(undefined);
};

const authoredStrings = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(authoredStrings);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => [key, ...authoredStrings(entry)]);
};

const usesStaticAccess = (node: ExpressionNode): boolean => {
  switch (node.kind) {
    case "Literal":
      return true;
    case "Path":
      return node.segments.every((segment) => segment.type !== "dynamic");
    case "Access":
      return usesStaticAccess(node.target) && node.segments.every((segment) => segment.type !== "dynamic");
    case "ArrayLiteral":
      return node.elements.every(usesStaticAccess);
    case "ObjectLiteral":
      return node.entries.every(({ value }) => usesStaticAccess(value));
    case "Call":
      return node.args.every(usesStaticAccess);
    case "Conditional":
      return [node.test, node.consequent, node.alternate].every(usesStaticAccess);
  }
};

const checkPath = (index: number): ValidationIssuePath => ["checks", index, "assert"];
const checkIssue = (index: number, message: string, at = checkPath) =>
  invalidManifestIssues({ path: at(index), message }, []);
const compileChecks = (
  checks: TemplateSource["checks"],
  declared: { readonly answers: ReadonlySet<string>; readonly values: ReadonlySet<string> },
  secrets: ReadonlySet<string>,
  scopes: readonly string[] = ["answers", "values", "instance", "project"],
  at = checkPath,
) => {
  const assertions: {
    readonly expression: ExpressionNode;
    readonly answerNames: readonly string[];
    readonly message: string;
    readonly remediation?: string;
  }[] = [];
  for (const [index, { assert, message, remediation }] of (checks ?? []).entries()) {
    const parsed = parseExpressionEither(assert, { filePath: "template.yml" });
    const segment = Result.isSuccess(parsed) && parsed.success.whole ? parsed.success.segments[0] : undefined;
    if (segment?.kind !== "InterpolationSegment")
      return Result.fail(checkIssue(index, "Use one whole expression.", at));
    const { expression } = segment;
    if (!usesStaticAccess(expression) || !expressionTouchesOnlyScopes(expression, scopes, projectHelpers))
      return Result.fail(
        checkIssue(
          index,
          "Use named answers and values, the instance name, project inputs, and template helpers.",
          at,
        ),
      );
    const answers = expressionScopeMembers(expression, "answers");
    const values = expressionScopeMembers(expression, "values");
    const secret = [...answers.members].find((name) => secrets.has(name));
    if (secret !== undefined) return Result.fail(checkIssue(index, secretAnswerIssue(secret), at));
    if (
      !answers.analyzable ||
      !values.analyzable ||
      [...answers.members].some((name) => !declared.answers.has(name)) ||
      [...values.members].some((name) => !declared.values.has(name))
    )
      return Result.fail(checkIssue(index, "Reference only declared answers and values by name.", at));
    assertions.push({
      expression,
      answerNames: [...answers.members],
      message,
      ...(remediation === undefined ? {} : { remediation }),
    });
  }
  return Result.succeed(assertions);
};

const normalizeDecimal = (text: string): string => {
  const [integer = "", fraction = ""] = text.split(".");
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") end--;
  return integer.replace(/^(-?)0+(?=\d)/u, "$1") + (end > 0 ? `.${fraction.slice(0, end)}` : "");
};

// Inspect authored tokens once, including anchor definitions, before aliases are projected.
export function lossyNumberOffset(
  document: YamlDocument,
  node: YamlNode = document.root,
): number | undefined {
  if (node.kind === "scalar" && typeof node.value === "number") {
    const offset = node.anchor?.valueStart ?? node.start;
    const token = document.text.slice(offset, node.end);
    if (normalizeDecimal(token) !== numberText(node.value)) return offset;
  } else if (node.kind === "mapping" || node.kind === "sequence") {
    for (const { value } of node.kind === "mapping" ? node.entries : node.items) {
      const offset = lossyNumberOffset(document, value);
      if (offset !== undefined) return offset;
    }
  }
  return undefined;
}

const [fileStep, messageStep, applicationStep, landoStep] = TemplateSource.fields.steps.schema.value.members;
const placement = { before: fileStep.fields.id, after: fileStep.fields.id };
const drop = Schema.Literal(true);
const LocalTemplateSource = Schema.Struct({
  ...TemplateSource.fields,
  questions: Schema.optionalKey(
    Schema.Array(
      Schema.Union([TemplateQuestion, Schema.Struct({ name: TemplateQuestion.fields.name, drop })]),
    ),
  ),
  values: Schema.optionalKey(
    Schema.Record(
      TemplateSource.fields.values.schema.key,
      Schema.Union([Schema.String, Schema.Struct({ drop })]),
    ),
  ),
  rules: Schema.optionalKey(
    Schema.Array(
      Schema.Union([TemplateSource.fields.rules.schema.value, Schema.Struct({ match: Schema.String, drop })]),
    ),
  ),
  merges: Schema.optionalKey(
    Schema.Array(
      Schema.Union([TemplateSource.fields.merges.schema.value, Schema.Struct({ path: Schema.String, drop })]),
    ),
  ),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ ...fileStep.fields, ...placement }),
        Schema.Struct({ ...messageStep.fields, ...placement }),
        Schema.Struct({ ...applicationStep.fields, ...placement }),
        Schema.Struct({ ...landoStep.fields, ...placement }),
      ]),
    ),
  ),
});
export type LocalTemplateSource = typeof LocalTemplateSource.Type;

export function parseTemplateSource(content: string): Result.Result<TemplateSource, TemplateManifestError>;
export function parseTemplateSource(
  content: string,
  scope: "local",
): Result.Result<LocalTemplateSource, TemplateManifestError>;
export function parseTemplateSource(
  content: string,
  scope?: "local",
): Result.Result<TemplateSource | LocalTemplateSource, TemplateManifestError> {
  const malformed = (cause: unknown) => {
    if (!(cause instanceof YamlReadError))
      return invalidManifest("Expected a single YAML mapping with unique keys.");
    const { message, remediation } = describeManifestYamlProblem("template.yml", cause.problem);
    return invalidManifest(remediation === undefined ? message : `${message} ${remediation}`);
  };
  const parsed = Result.try({ try: () => readYamlDocument(content, PLAIN_YAML_POLICY), catch: malformed });
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
  const offset = lossyNumberOffset(parsed.success);
  if (offset !== undefined)
    return Result.fail(
      invalidManifest(
        `A number on line ${yamlLine(parsed.success, offset).number} cannot be represented without loss. Use a representable decimal or quote the value to keep it as text.`,
      ),
    );
  const document = Result.try({
    try: () => yamlDocumentValue(parsed.success),
    catch: malformed,
  });
  if (Result.isFailure(document)) return Result.fail(document.failure);
  const input = document.success;
  const schema =
    scope === "local" && typeof input === "object" && input !== null && Object.hasOwn(input, "extends")
      ? LocalTemplateSource
      : TemplateSource;
  const decoded = Schema.decodeUnknownResult(schema)(input, {
    onExcessProperty: "error",
    errors: "all",
    reportInput: false,
  });
  if (Result.isFailure(decoded)) {
    const [first, ...others] = validationIssuesFromSchemaIssue(decoded.failure.issue, {
      input: document.success,
      landofileKeyRenames: false,
    });
    return Result.fail(
      first === undefined
        ? invalidManifest("Expected valid standalone template declarations.")
        : invalidManifestIssues(first, others),
    );
  }
  return Result.succeed(decoded.success);
}

export const compileTemplateSource = (
  content: string,
  hasDefaultFiles: boolean,
  kind: "local" | "bundled" = "local",
) => {
  const parsed = parseTemplateSource(content);
  return Result.isFailure(parsed)
    ? Result.fail(parsed.failure)
    : compileTemplateDeclarations(parsed.success, hasDefaultFiles, kind);
};

export const requiredTemplateStepId = (locator: string, index: number) =>
  /^[a-z][a-z0-9-]*$/u.test(locator) ? `require-${locator}` : `require-${index + 1}`;

export const compileTemplateDeclarations = (
  source: TemplateSource,
  hasDefaultFiles: boolean,
  kind: "local" | "bundled" = "local",
  mergePositions?: readonly number[],
) => {
  if (source.extends !== undefined)
    return Result.fail(invalidManifest("Only a local template can extend a bundled parent."));
  if (kind === "bundled" && source.steps?.some((step) => "template" in step))
    return Result.fail(
      invalidManifest("Only standalone local templates support applying bundled templates."),
    );
  if (kind === "bundled" && (source.requires?.templates?.length ?? 0) > 0)
    return Result.fail(invalidManifest("Bundled templates cannot declare requires.templates."));
  const target = source.target ?? ("new" as const);
  if (source.addTo !== undefined) {
    const issue = (message: string) => Result.fail(invalidManifestIssues({ path: ["addTo"], message }, []));
    if (target === "new")
      return issue("addTo applies only with --add. Set target to existing or either, or remove addTo.");
    const folder = parseExpressionEither(source.addTo, { filePath: "template.yml" });
    if (Result.isFailure(folder) || !expressionTouchesOnlyScopes(folder.success, ["project"], projectHelpers))
      return issue("Use a path inside the project, or an expression that reads only the project.");
  }
  const steps = [...normalizeFileMessageDeclarations(source.steps ?? [], hasDefaultFiles)];
  const landoSteps = steps.filter((step) => "lando" in step);
  if (landoSteps.length > 1 || (landoSteps.length > 0 && source.lando === undefined))
    return Result.fail(invalidManifest("Declare at most one Lando step and give it a Lando part."));
  if (source.lando !== undefined) {
    if (source.lando.recipe === undefined && source.lando.fragment === undefined)
      return Result.fail(invalidManifest("A Lando part requires a recipe or fragment."));
    if (source.lando.options !== undefined && source.lando.recipe === undefined)
      return Result.fail(invalidManifest("Lando option mappings require a recipe."));
    if (landoSteps.length === 0) {
      const insertion = steps.findLastIndex((step) => !("message" in step)) + 1;
      steps.splice(insertion, 0, { lando: true });
    }
  }
  const requiredTemplates = [...(source.requires?.templates ?? []).entries()].reverse();
  for (const [index, requirement] of requiredTemplates) {
    const id = requiredTemplateStepId(requirement, index);
    steps.unshift({ id, instance: id, template: requirement });
  }
  const merges = source.merges ?? [];
  const associations =
    mergePositions === undefined
      ? assignMergeSteps({ steps, selectors: merges.map((merge) => merge.step) })
      : Result.succeed(mergePositions.map((position) => position + requiredTemplates.length));
  if (Result.isFailure(associations))
    return Result.fail(
      invalidManifest(`Merge ${associations.failure.mergeIndex + 1} must select exactly one files step.`),
    );
  const ids = validateStepIds(steps.map((step, index) => templateStepId(step, index)));
  if (Result.isFailure(ids)) return Result.fail(ids.failure);
  const questions = source.questions ?? [];
  const secrets = secretQuestionNames(questions);
  const positions = new Map<string, number>();
  for (const [index, question] of questions.entries()) {
    if (positions.has(question.name)) return Result.fail(invalidManifest("Question names must be unique."));
    positions.set(question.name, index + 1);
  }
  if (source.detect !== undefined) {
    const detection = compileChecks(
      [{ assert: source.detect, message: "Detect the template." }],
      { answers: new Set(), values: new Set() },
      secrets,
      ["project"],
      () => ["detect"],
    );
    if (Result.isFailure(detection)) return Result.fail(detection.failure);
  }
  const assertions = compileChecks(
    source.checks,
    { answers: new Set(positions.keys()), values: new Set(Object.keys(source.values ?? {})) },
    secrets,
  );
  if (Result.isFailure(assertions)) return Result.fail(assertions.failure);
  const rules = (source.rules ?? []).map(({ mode, ...rule }) => ({
    ...rule,
    ...(mode === undefined ? {} : { mode: Number.parseInt(mode, 8) }),
  }));
  const values = source.values ?? {};
  // Schedule each value as soon as the answers it reads have been collected.
  const scheduled = new Map<string, number>();
  const dependencies = (expression: string, requireNamedReferences = true) => {
    const ast = parse(expression);
    if (Result.isFailure(ast)) return Result.fail(ast.failure);
    let after = 0;
    for (const [scope, available] of [
      ["answers", positions],
      ["values", scheduled],
    ] as const) {
      const references = expressionScopeMembers(ast.success, scope);
      if (requireNamedReferences && !references.analyzable)
        return Result.fail(invalidManifest("Reference answers and values by name."));
      for (const member of references.members) {
        if (scope === "answers" && secrets.has(member))
          return Result.fail(invalidManifest(secretAnswerIssue(member)));
        const index = available.get(member);
        if (index === undefined)
          return Result.fail(invalidManifest(`Unknown or forward reference to ${scope}.${member}.`));
        after = Math.max(after, index);
      }
    }
    return Result.succeed(after);
  };
  const valueBatches = Array.from({ length: questions.length + 1 }, () => new Map<string, string>());
  for (const [name, expression] of Object.entries(values)) {
    const result = dependencies(expression);
    if (Result.isFailure(result)) return Result.fail(result.failure);
    scheduled.set(name, result.success);
    valueBatches[result.success]?.set(name, expression);
  }
  for (const [index, question] of questions.entries()) {
    for (const expression of [question.when, question.choicesFrom, question.default]) {
      if (typeof expression !== "string") continue;
      const result = dependencies(expression);
      if (Result.isFailure(result)) return Result.fail(result.failure);
      if (result.success > index)
        return Result.fail(invalidManifest(`Question ${question.name} can only use earlier answers.`));
    }
  }
  for (const [index, merge] of merges.entries()) {
    for (const segment of merge.path.split("/")) {
      const result = dependencies(segment, false);
      if (Result.isFailure(result))
        return Result.fail(manifestAt(`Merge ${index + 1} path`, result.failure, ["merges", index, "path"]));
    }
    for (const { at, expression } of mergeExpressions(merge)) {
      const result = dependencies(expression, false);
      if (Result.isFailure(result))
        return Result.fail(
          manifestAt(`Merge ${index + 1} for ${merge.path}`, result.failure, ["merges", index, ...at]),
        );
    }
  }
  for (const [index, step] of steps.entries()) {
    for (const expression of [step.when, "message" in step ? step.message : undefined]) {
      if (expression === undefined) continue;
      const result = dependencies(expression);
      if (Result.isFailure(result))
        return Result.fail(manifestAt(`Step ${templateStepId(step, index)}`, result.failure));
    }
    if (!("template" in step)) continue;
    for (const [name, mapping] of Object.entries(step.answers ?? {})) {
      if (typeof mapping !== "string") continue;
      const result = dependencies(mapping);
      if (Result.isFailure(result))
        return Result.fail(manifestAt(`Answer ${qualifyTemplateName(name, step.id)}`, result.failure));
    }
  }
  for (const text of authoredStrings([source.lando?.options, source.lando?.fragment])) {
    const result = refuseSecretAnswers(text, secrets);
    if (Result.isFailure(result)) return Result.fail(manifestAt("Lando part", result.failure, ["lando"]));
  }
  for (const rule of rules) {
    if (rule.when === undefined) continue;
    const result = dependencies(rule.when);
    if (Result.isFailure(result)) return Result.fail(result.failure);
  }
  return Result.succeed({
    ...source,
    ...(assertions.success.length ? { assertions: assertions.success } : {}),
    questions,
    values,
    steps,
    rules,
    merges,
    valueBatches,
    assignments: associations.success,
    target,
  });
};
export type CompiledTemplateSource = Result.Result.Success<ReturnType<typeof compileTemplateDeclarations>>;
export const validateTemplateChecks = Effect.fn("Template.validateChecks")(function* (
  source: CompiledTemplateSource,
  {
    answers,
    values,
    instance,
    project,
    projectHelpers,
  }: Pick<TemplateScopes, "answers" | "values" | "instance" | "project" | "projectHelpers">,
) {
  const context: ExpressionContext & Pick<TemplateScopes, "answers" | "values" | "instance" | "project"> = {
    answers,
    values,
    instance,
    project,
  };
  for (const [index, assertion] of (source.assertions ?? []).entries()) {
    if (assertion.answerNames.some((name) => !Object.hasOwn(answers, name)))
      return yield* Effect.fail(checkIssue(index, "A referenced answer was not collected."));
    const result = evaluateExpressionEither(assertion.expression, context, {
      helperOverrides: projectHelpers,
    });
    if (Result.isFailure(result))
      return yield* Effect.fail(
        checkIssue(
          index,
          result.failure instanceof TemplateProjectReadError
            ? result.failure.message
            : "Could not evaluate the assertion.",
        ),
      );
    if (typeof result.success !== "boolean")
      return yield* Effect.fail(checkIssue(index, "The assertion must return a boolean."));
    if (!result.success)
      return yield* Effect.fail(
        new TemplateRequirementError({
          message: assertion.message,
          remediation: assertion.remediation ?? "Adjust the template answers or choose a different template.",
        }),
      );
  }
});

/** @public Core's template declarations reference this type through inferred return values. */
export type { CompiledFileMessageDeclaration } from "./file-message-declarations.ts";

export { mergeExpression } from "./merge-expressions.ts";

export const qualifyTemplateName = (name: string, prefix?: string) =>
  prefix === undefined ? name : `${prefix}.${name}`;

export const templateStepId = (step: { readonly id?: string }, index: number, prefix?: string) =>
  qualifyTemplateName(step.id ?? String(index + 1), prefix);

export const validateStepIds = (ids: readonly string[]) => {
  const used = new Set<string>();
  for (const id of ids) {
    if (used.has(id))
      return Result.fail(
        invalidManifest(
          `Step IDs must be unique, including generated and qualified IDs: ${JSON.stringify(id)}.`,
        ),
      );
    used.add(id);
  }
  return Result.succeed(undefined);
};

export const validateTemplateApplication = (
  step: Extract<CompiledTemplateSource["steps"][number], { readonly template: string }>,
  child: CompiledTemplateSource,
) => {
  if (step.id === undefined && child.questions.some(({ name }) => !Object.hasOwn(step.answers ?? {}, name)))
    return Result.fail(invalidManifest("A template step exposing questions must declare an id."));
  const secrets = secretQuestionNames(child.questions);
  for (const name of Object.keys(step.answers ?? {})) {
    if (secrets.has(name))
      return Result.fail(
        invalidManifest(
          `Step ${step.id}: question ${qualifyTemplateName(name, step.id)} is secret, so answers cannot map it. Remove the mapping and Lando asks for it.`,
        ),
      );
    if (!child.questions.some((question) => question.name === name))
      return Result.fail(
        invalidManifest(
          `Step ${step.id}: answer mapping targets unknown question ${qualifyTemplateName(name, step.id)}.`,
        ),
      );
  }
  return Result.succeed(undefined);
};

type ComposedStep = NonNullable<TemplateSource["steps"]>[number];

const placementName = (id: string) => JSON.stringify(id.length > 64 ? `${id.slice(0, 64)}…` : id);

const parentAnchorHint = (anchors: ReadonlySet<string>) => {
  if (anchors.size === 0) return "The parent has no explicitly named steps.";
  const names: string[] = [];
  for (const anchor of anchors) {
    if (names.length === 8) break;
    names.push(placementName(anchor));
  }
  const remaining = anchors.size - names.length;
  return `Available parent anchors: ${names.join(", ")}${remaining === 0 ? "" : ` (and ${remaining} more)`}.`;
};

interface InheritanceStep {
  readonly declaration: ComposedStep;
  readonly origin: "parent" | "child";
  readonly index: number;
}

const placeLocalChildSteps = (
  parent: readonly InheritanceStep[],
  child: NonNullable<LocalTemplateSource["steps"]>,
) => {
  const anchors = new Set(parent.flatMap(({ declaration: { id } }) => (id === undefined ? [] : [id])));
  const before = new Map<string, InheritanceStep[]>();
  const after = new Map<string, InheritanceStep[]>();
  const replacements = new Map<string, InheritanceStep>();
  const trailing: InheritanceStep[] = [];
  const childIds = new Set<string>();
  for (const [index, { before: insertBefore, after: insertAfter, ...declaration }] of child.entries()) {
    if (declaration.id !== undefined) {
      if (childIds.has(declaration.id)) return Result.fail(invalidManifest("Child step IDs must be unique."));
      childIds.add(declaration.id);
    }
    if (insertBefore !== undefined && insertAfter !== undefined)
      return Result.fail(invalidManifest("Set before or after on a child step, not both."));
    const target = insertBefore ?? insertAfter;
    const step = { declaration, origin: "child" as const, index };
    const replaces = declaration.id !== undefined && anchors.has(declaration.id);
    if (replaces && declaration.id !== undefined) {
      if (target === declaration.id) return Result.fail(invalidManifest("A step cannot anchor to itself."));
      replacements.set(declaration.id, step);
    }
    if (target === undefined) {
      if (!replaces) trailing.push(step);
      continue;
    }
    if (!anchors.has(target))
      return Result.fail(
        invalidManifest(
          `Step ${insertBefore === undefined ? "after" : "before"}: no explicitly named parent step ${placementName(target)}. ${parentAnchorHint(anchors)}`,
        ),
      );
    const group = insertBefore === undefined ? after : before;
    const bucket = group.get(target) ?? [];
    bucket.push(step);
    group.set(target, bucket);
  }
  const relocated = new Set([...before.values(), ...after.values()].flat());
  const steps: InheritanceStep[] = [];
  const pending: { step: InheritanceStep; emit: boolean }[] = [];
  const enqueue = (group: readonly InheritanceStep[]) => {
    for (const step of [...group].reverse()) pending.push({ step, emit: false });
  };
  const roots = parent
    .map((step) => replacements.get(step.declaration.id ?? "") ?? step)
    .filter((step) => !relocated.has(step));
  enqueue(roots);
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { step, emit } = entry;
    const id = step.declaration.id;
    if (emit || id === undefined) {
      steps.push(step);
      continue;
    }
    enqueue(after.get(id) ?? []);
    pending.push({ step, emit: true });
    enqueue(before.get(id) ?? []);
  }
  // Every relocated step has exactly one anchor. A missing step can only belong to a cycle.
  if (steps.length !== roots.length + relocated.size)
    return Result.fail(invalidManifest("Step placement cannot form a cycle."));
  steps.push(...trailing);
  return Result.succeed(steps);
};

const overlay = <T, U extends T | { readonly drop: true }>(
  parent: Iterable<readonly [string, T]>,
  child: Iterable<readonly [string, U]>,
): Map<string, T> => {
  const entries = new Map(parent);
  for (const [key, value] of child) {
    if (typeof value === "object" && value !== null && "drop" in value) entries.delete(key);
    else entries.set(key, value as T);
  }
  return entries;
};

function mergeNamedEntries<T>(
  parent: readonly T[],
  child: readonly (readonly [string, T | { readonly drop: true }])[],
  keyOf: (entry: T) => string,
): T[] {
  const changes = new Map<string, T[]>();
  for (const [key, declaration] of child) {
    if (typeof declaration === "object" && declaration !== null && "drop" in declaration)
      changes.set(key, []);
    else {
      const group = changes.get(key) ?? [];
      group.push(declaration as T);
      changes.set(key, group);
    }
  }
  const composed: T[] = [];
  const replaced = new Set<string>();
  for (const declaration of parent) {
    const key = keyOf(declaration);
    const pending = changes.get(key);
    if (pending === undefined) composed.push(declaration);
    else if (!replaced.has(key)) {
      composed.push(...pending);
      replaced.add(key);
    }
  }
  for (const [key, declarations] of changes) if (!replaced.has(key)) composed.push(...declarations);
  return composed;
}

export const applyInheritedRuleUpdates = (
  parent: CompiledTemplateSource["rules"],
  updates: readonly (readonly [string, CompiledTemplateSource["rules"][number] | { readonly drop: true }])[],
) => mergeNamedEntries(parent, updates, (rule) => rule.match);

export const compileLocalTemplateChild = (
  { extends: parentLocator, ...child }: LocalTemplateSource,
  parent: CompiledTemplateSource,
  hasDefaultFiles: boolean,
) => {
  if (parentLocator === undefined) return Result.fail(invalidManifest("A parent locator is required."));
  const requiredIds = new Set(parent.requires?.templates?.map(requiredTemplateStepId) ?? []);
  const parentSteps = parent.steps.flatMap((declaration, index): InheritanceStep[] =>
    declaration.id !== undefined && requiredIds.has(declaration.id)
      ? []
      : [{ declaration, origin: "parent", index }],
  );
  const ownSteps: NonNullable<LocalTemplateSource["steps"]>[number][] = [...(child.steps ?? [])];
  if (hasDefaultFiles && !ownSteps.some((step) => "files" in step)) ownSteps.unshift({ files: {} });
  const placed = placeLocalChildSteps(parentSteps, ownSteps);
  if (Result.isFailure(placed)) return Result.fail(placed.failure);
  const ordered = placed.success;
  const lando = child.lando ?? parent.lando;
  if (lando !== undefined && !ordered.some(({ declaration }) => "lando" in declaration)) {
    const index = ordered.findLastIndex(({ declaration }) => !("message" in declaration)) + 1;
    ordered.splice(index, 0, { declaration: { lando: true }, origin: "child", index: ownSteps.length });
  }
  const questions = overlay(
    parent.questions.map((item) => [item.name, item] as const),
    (child.questions ?? []).map((item) => [item.name, item] as const),
  );
  const values = overlay(Object.entries(parent.values), Object.entries(child.values ?? {}));
  type AuthoredRule = NonNullable<TemplateSource["rules"]>[number];
  type CompiledRule = CompiledTemplateSource["rules"][number];
  const ownRules = mergeNamedEntries<AuthoredRule>(
    [],
    (child.rules ?? []).map((item) => [item.match, item] as const),
    (item) => item.match,
  );
  const ruleUpdates: [string, CompiledRule | { readonly drop: true }][] = [];
  for (const item of child.rules ?? []) {
    if ("drop" in item) ruleUpdates.push([item.match, item]);
    else {
      const { mode, ...rule } = item;
      ruleUpdates.push([
        item.match,
        { ...rule, ...(mode === undefined ? {} : { mode: Number.parseInt(mode, 8) }) },
      ]);
    }
  }
  const merges = mergeNamedEntries<CompiledTemplateSource["merges"][number]>(
    parent.merges,
    (child.merges ?? []).map((item) => [item.path, item] as const),
    (item) => item.path,
  );
  const mergePositions: number[] = [];
  for (const merge of merges) {
    const exactParent = parent.merges.indexOf(merge);
    const inherited =
      exactParent === -1
        ? [
            ...new Set(
              parent.merges.flatMap(({ path }, index) =>
                path === merge.path ? [parent.assignments[index]] : [],
              ),
            ),
          ]
        : [parent.assignments[exactParent]];
    if (merge.step === undefined && inherited.length > 1)
      return Result.fail(
        invalidManifest(`Merge for ${merge.path} must identify the files step it replaces.`),
      );
    const parentAssignment = inherited[0];
    const matches = ordered.flatMap(({ declaration, origin, index }, position) => {
      if (!("files" in declaration)) return [];
      if (merge.step !== undefined) return merge.step === declaration.id ? [position] : [];
      const inheritedId = parentAssignment === undefined ? undefined : parent.steps[parentAssignment]?.id;
      const selected =
        parentAssignment === undefined
          ? origin === "child"
          : inheritedId === undefined
            ? origin === "parent" && index === parentAssignment
            : declaration.id === inheritedId;
      return selected ? [position] : [];
    });
    if (matches.length !== 1 || matches[0] === undefined)
      return Result.fail(invalidManifest(`Merge for ${merge.path} must select exactly one files step.`));
    mergePositions.push(matches[0]);
  }
  const { rules: _rules, questions: _questions, values: _values, merges: _merges, ...identity } = child;
  const requires = child.requires === undefined ? parent.requires : { ...parent.requires, ...child.requires };
  const target = child.target ?? parent.target;
  const compiled = compileTemplateDeclarations(
    {
      ...identity,
      target,
      ...(child.addTo === undefined && parent.addTo !== undefined && target !== "new"
        ? { addTo: parent.addTo }
        : {}),
      ...(requires === undefined ? {} : { requires }),
      ...(child.checks === undefined && parent.checks !== undefined ? { checks: parent.checks } : {}),
      ...(child.detect === undefined && parent.detect !== undefined ? { detect: parent.detect } : {}),
      ...(child.conflicts === undefined && parent.conflicts !== undefined
        ? { conflicts: parent.conflicts }
        : {}),
      ...(lando === undefined ? {} : { lando }),
      questions: [...questions.values()],
      values: Object.fromEntries(values),
      steps: ordered.map(({ declaration }) => declaration),
      merges,
      rules: ownRules,
    },
    false,
    "local",
    mergePositions,
  );
  if (Result.isFailure(compiled)) return Result.fail(compiled.failure);
  const start = requires?.templates?.length ?? 0;
  return Result.succeed({
    source: compiled.success,
    parentStepIndices: new Map(
      ordered.flatMap(({ origin, index }, position) =>
        origin === "parent" ? [[start + position, index] as const] : [],
      ),
    ),
    ruleUpdates,
  });
};
