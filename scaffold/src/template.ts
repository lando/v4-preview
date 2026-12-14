import {
  type ExpressionContext,
  type ExpressionNode,
  evaluateExpressionEither,
  evaluateTemplateEither,
  expressionScopeMembers,
  expressionTouchesOnlyScopes,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import {
  TemplateSource,
  formatValidationIssueLine,
  validationIssuesFromSchemaIssue,
} from "@lando/sdk/schema";
import {
  PLAIN_YAML_POLICY,
  type YamlDocument,
  type YamlNode,
  numberText,
  readYamlDocument,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";
import { Effect, Result, Schema } from "effect";
import { compileFileMessageDeclarations } from "./file-message-declarations.ts";
import { assignMergeSteps } from "./merge-step-assignment.ts";

export class TemplateManifestError extends Schema.TaggedError<TemplateManifestError>()(
  "TemplateManifestError",
  {
    message: Schema.String,
    issues: Schema.Array(Schema.String),
    remediation: Schema.String,
  },
) {}

class TemplateRequirementError extends Schema.TaggedError<TemplateRequirementError>()(
  "TemplateRequirementError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export const invalidManifest = (issue: string, others: readonly string[] = []) =>
  new TemplateManifestError({
    message: `Invalid template.yml. ${issue}`,
    issues: [issue, ...others],
    remediation: "Check the local template and run lando templates:validate again.",
  });

export const TemplateChecks = TemplateSource.fields.checks;

export type TemplateScopes = {
  readonly host: { readonly os: string; readonly arch: string };
  readonly template: { readonly id: string; readonly version: string };
  readonly destination: { readonly name: string; readonly path: string };
  readonly instance: string;
  readonly mode: "new" | "add";
  readonly project: Readonly<Record<string, unknown>>;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly values: Readonly<Record<string, unknown>>;
};

const parse = (source: string) => {
  const ast = parseExpressionEither(source, { filePath: "template.yml" });
  if (
    Result.isFailure(ast) ||
    !expressionTouchesOnlyScopes(ast.success, [
      "host",
      "template",
      "destination",
      "instance",
      "mode",
      "project",
      "answers",
      "values",
    ])
  )
    return Result.fail(invalidManifest("An expression is invalid or uses an unavailable scope."));
  return Result.succeed(ast.success);
};
export const evaluate = (source: string, scopes: TemplateScopes) => {
  const parsed = parse(source);
  if (Result.isFailure(parsed)) return Effect.fail(parsed.failure);
  const value = evaluateTemplateEither(parsed.success, scopes);
  return Result.isSuccess(value)
    ? Effect.succeed(value.success)
    : Effect.fail(
        invalidManifest(
          "Could not evaluate a template expression. Check the question order and referenced names.",
        ),
      );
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

const checkIssue = (index: number, issue: string) => invalidManifest(`checks[${index}].assert: ${issue}`);
const compileChecks = (checks: TemplateSource["checks"], questions: ReadonlyMap<string, number>) => {
  const assertions: {
    readonly expression: ExpressionNode;
    readonly answerNames: readonly string[];
    readonly message: string;
  }[] = [];
  for (const [index, { assert, message }] of (checks ?? []).entries()) {
    const parsed = parseExpressionEither(assert, { filePath: "template.yml" });
    const segment = Result.isSuccess(parsed) && parsed.success.whole ? parsed.success.segments[0] : undefined;
    if (segment?.kind !== "InterpolationSegment")
      return Result.fail(checkIssue(index, "Use one whole expression."));
    const { expression } = segment;
    if (!usesStaticAccess(expression) || !expressionTouchesOnlyScopes(expression, ["answers"]))
      return Result.fail(checkIssue(index, "Use only named answers and pure expression helpers."));
    const { analyzable, members } = expressionScopeMembers(expression, "answers");
    if (!analyzable || [...members].some((name) => !questions.has(name)))
      return Result.fail(checkIssue(index, "Reference only declared answers by name."));
    assertions.push({ expression, answerNames: [...members], message });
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

export const parseTemplateSource = (content: string) => {
  const malformed = () => invalidManifest("Expected a single YAML mapping with unique keys.");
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
  const decoded = Schema.decodeUnknownResult(TemplateSource)(document.success, {
    onExcessProperty: "error",
    errors: "all",
    reportInput: false,
  });
  if (Result.isFailure(decoded)) {
    const [first, ...others] = validationIssuesFromSchemaIssue(decoded.failure.issue, {
      input: document.success,
      landofileKeyRenames: false,
    }).map(formatValidationIssueLine);
    return Result.fail(invalidManifest(first ?? "Expected valid standalone template declarations.", others));
  }
  return Result.succeed(decoded.success);
};

export const compileTemplateSource = (content: string, hasDefaultFiles: boolean) => {
  const parsed = parseTemplateSource(content);
  return Result.isFailure(parsed)
    ? Result.fail(parsed.failure)
    : compileTemplateDeclarations(parsed.success, hasDefaultFiles);
};

export const compileTemplateDeclarations = (source: TemplateSource, hasDefaultFiles: boolean) => {
  if (source.extends !== undefined)
    return Result.fail(invalidManifest("Only a local template can extend a bundled parent."));
  const compiled = compileFileMessageDeclarations({ declarations: source.steps ?? [], hasDefaultFiles });
  if (Result.isFailure(compiled))
    return Result.fail(invalidManifest("Only files and message steps are supported."));
  const steps = compiled.success;
  const merges = source.merges ?? [];
  const associations = assignMergeSteps({ steps, selectors: merges.map((merge) => merge.step) });
  if (Result.isFailure(associations))
    return Result.fail(
      invalidManifest(`Merge ${associations.failure.mergeIndex + 1} must select exactly one files step.`),
    );
  const ids = steps.flatMap((step) => (step.id === undefined ? [] : [step.id]));
  if (new Set(ids).size !== ids.length) return Result.fail(invalidManifest("Step IDs must be unique."));
  const questions = source.questions ?? [];
  const positions = new Map<string, number>();
  for (const [index, question] of questions.entries()) {
    if (positions.has(question.name)) return Result.fail(invalidManifest("Question names must be unique."));
    positions.set(question.name, index + 1);
  }
  const assertions = compileChecks(source.checks, positions);
  if (Result.isFailure(assertions)) return Result.fail(assertions.failure);
  const rules = source.rules ?? [];
  const values = source.values ?? {};
  // Schedule each value as soon as the answers it reads have been collected.
  const scheduled = new Map<string, number>();
  const dependencies = (expression: string) => {
    const ast = parse(expression);
    if (Result.isFailure(ast)) return Result.fail(ast.failure);
    let after = 0;
    for (const [scope, available] of [
      ["answers", positions],
      ["values", scheduled],
    ] as const) {
      const references = expressionScopeMembers(ast.success, scope);
      if (!references.analyzable)
        return Result.fail(invalidManifest("Reference answers and values by name."));
      for (const member of references.members) {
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
  for (const expression of [
    ...steps.flatMap((s) => [s.when, "message" in s ? s.message : undefined]),
    ...rules.map((r) => r.when),
  ]) {
    if (expression === undefined) continue;
    const result = dependencies(expression);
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
    target: source.target ?? ("new" as const),
  });
};
export type CompiledTemplateSource = Result.Result.Success<ReturnType<typeof compileTemplateDeclarations>>;
export const validateTemplateChecks = Effect.fn("Template.validateChecks")(function* (
  source: CompiledTemplateSource,
  answers: TemplateScopes["answers"],
) {
  const context: ExpressionContext & Pick<TemplateScopes, "answers"> = { answers };
  for (const [index, assertion] of (source.assertions ?? []).entries()) {
    if (assertion.answerNames.some((name) => !Object.hasOwn(answers, name)))
      return yield* Effect.fail(checkIssue(index, "A referenced answer was not collected."));
    const result = evaluateExpressionEither(assertion.expression, context);
    if (Result.isFailure(result))
      return yield* Effect.fail(checkIssue(index, "Could not evaluate the assertion."));
    if (typeof result.success !== "boolean")
      return yield* Effect.fail(checkIssue(index, "The assertion must return a boolean."));
    if (!result.success)
      return yield* Effect.fail(
        new TemplateRequirementError({
          message: assertion.message,
          remediation: "Adjust the template answers or choose a different template.",
        }),
      );
  }
});

/** @public Core's template declarations reference this type through inferred return values. */
export type { CompiledFileMessageDeclaration } from "./file-message-declarations.ts";

export const compileLocalTemplateChild = (
  { extends: parentId, ...child }: TemplateSource,
  parent: CompiledTemplateSource,
  hasDefaultFiles: boolean,
) => {
  if (parentId !== parent.id || parent.extends !== undefined || parent.target !== "new")
    return Result.fail(invalidManifest("Expected a bundled parent for a new project."));
  if (child.target !== undefined && child.target !== "new")
    return Result.fail(
      invalidManifest("Remove target or set target: new when extending a bundled template."),
    );
  for (const field of ["questions", "values", "rules", "merges", "checks"] as const) {
    if (child[field] !== undefined)
      return Result.fail(
        invalidManifest(
          `Remove child ${field}: extending templates can only append files and message steps.`,
        ),
      );
  }
  if (Object.hasOwn(parent, "requires") || Object.hasOwn(parent, "checks"))
    return Result.fail(
      invalidManifest("This bundled parent has requirements that inheritance does not support."),
    );
  if (parent.merges.length)
    return Result.fail(invalidManifest("An extending template cannot use parent merges."));
  if (parent.rules.some((rule) => rule.replace))
    return Result.fail(invalidManifest("An extending template cannot use parent file replacement rules."));
  const steps = child.steps ?? [];
  if (
    hasDefaultFiles &&
    !steps.some((step) => "files" in step && (step.files.directory ?? "files") === "files")
  )
    return Result.fail(
      invalidManifest("Add an explicit files step for the child template's files directory."),
    );
  return compileTemplateDeclarations(
    {
      ...child,
      questions: parent.questions,
      values: parent.values,
      rules: parent.rules,
      steps: [...parent.steps, ...steps],
    },
    false,
  );
};
