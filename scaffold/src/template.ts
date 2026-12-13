import {
  evaluateTemplateEither,
  expressionScopeMembers,
  expressionTouchesOnlyScopes,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import { PromptSpec, RecipeSource } from "@lando/sdk/schema";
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
export const invalidManifest = (issue: string) =>
  new TemplateManifestError({
    message: `Invalid template.yml. ${issue}`,
    issues: [issue],
    remediation: "Check the local template and run lando templates:validate again.",
  });

const identifier = Schema.String.check(
  Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[a-zA-Z][a-zA-Z0-9_-]*$/u),
);
const text = Schema.String.check(Schema.isPattern(/\S/u));
export const Question = Schema.Struct({
  ...PromptSpec.fields,
  name: identifier,
  message: text,
  when: Schema.optionalKey(text),
  choicesFrom: Schema.optionalKey(text),
  flag: Schema.optionalKey(identifier),
});
const mergeFields = { path: text, step: Schema.optionalKey(text) };
const Merge = Schema.Union([
  Schema.Struct({
    ...mergeFields,
    format: Schema.Literals(["json", "yaml", "env"]),
    set: Schema.Record(Schema.String, Schema.Json),
  }),
  Schema.Struct({ ...mergeFields, format: Schema.Literal("text"), block: text }),
]);
export type Merge = typeof Merge.Type;
const { id, version, authors, tags, deprecated } = RecipeSource.fields;
const FileManifest = Schema.Struct({
  id,
  title: text,
  description: text,
  version,
  authors,
  tags,
  deprecated,
  target: Schema.optionalKey(Schema.Literals(["new", "existing", "either"])),
  questions: Schema.optionalKey(Schema.Array(Question)),
  values: Schema.optionalKey(Schema.Record(identifier, Schema.String)),
  rules: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        match: text,
        render: Schema.optionalKey(Schema.Union([Schema.Literal(false), text])),
        replace: Schema.optionalKey(Schema.Boolean),
        when: Schema.optionalKey(text),
      }),
    ),
  ),
  merges: Schema.optionalKey(Schema.Array(Merge)),
  // The composed declaration compiler owns strict step decoding.
  steps: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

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

export const readTemplateDocument = (content: string) => {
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
  return Result.try({
    try: () => yamlDocumentValue(parsed.success),
    catch: malformed,
  });
};

export const compileTemplateSource = (content: string, hasDefaultFiles: boolean) => {
  const document = readTemplateDocument(content);
  if (Result.isFailure(document)) return Result.fail(document.failure);
  const decoded = Schema.decodeUnknownResult(FileManifest)(document.success, { onExcessProperty: "error" });
  if (Result.isFailure(decoded))
    return Result.fail(
      invalidManifest(
        "Expected identity fields and supported files-only declarations. Check for unknown keys or invalid field types.",
      ),
    );
  return compileTemplateDeclarations(decoded.success, hasDefaultFiles);
};

export const compileTemplateDeclarations = (source: typeof FileManifest.Type, hasDefaultFiles: boolean) => {
  const prerelease = source.version.split("+")[0]?.match(/-(.*)$/u)?.[1];
  if (prerelease?.split(".").some((part) => /^0\d+$/u.test(part)))
    return Result.fail(invalidManifest("Numeric prerelease identifiers cannot start with zero."));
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
    if (question.type === "secret" || question.type === "editor" || question.validate?.exists !== undefined)
      return Result.fail(invalidManifest("This template requires an unsupported prompt capability."));
    if (question.choices && question.choicesFrom)
      return Result.fail(invalidManifest("Use either choices or choicesFrom."));
  }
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
export type CompiledTemplateSource = Result.Result.Success<ReturnType<typeof compileTemplateSource>>;
export type { CompiledFileMessageDeclaration } from "./file-message-declarations.ts";
