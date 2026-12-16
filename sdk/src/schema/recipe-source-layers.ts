import { isDeepStrictEqual } from "node:util";
import { Result, Schema, type SchemaIssue } from "effect";
import { LANDOFILE_EXPRESSION_SCOPES, admitExpression } from "../expressions/admission.ts";
import type { ExpressionNode } from "../expressions/ast.ts";
import { containsReservedBinding } from "../expressions/bindings.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { evaluateExpressionEither } from "../expressions/evaluator.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import { mergeValuesWithOrigins } from "../landofile/overlay-merge.ts";
import {
  type ValueOrigins,
  type ValueWithOrigins,
  valueOriginAt,
  withValueOrigins,
} from "../landofile/overlay-origins.ts";
import { SNAPSHOT_RENDER_BUDGET, collectSnapshotTemplateViolations } from "../recipes/snapshot-template.ts";
import { LandofileShape } from "./landofile.ts";
import { LandofileAuthoringFragmentWire } from "./landofile-authoring.ts";
import { directiveMember } from "./landofile-directive-codec.ts";
import { LandofileSourceValue } from "./landofile-source.ts";
import type { RecipeConfigLayer, RecipeSource } from "./recipe-source.ts";
import {
  type RecipeCompileIssue,
  type RecipeCompileIssues,
  collectedIssues,
  recipeIssue,
  recipeOptionSuggestion,
  recipeSchemaIssues,
} from "./recipe-source-error.ts";
import {
  lowerSourceConfig,
  validateReadIncludePayloads,
  validateSourceConfig,
} from "./recipe-source-literals.ts";

export const RECIPE_SOURCE_VARIANT_BUDGET = 256;

const factorConditional = (
  test: ExpressionNode,
  consequent: ExpressionNode,
  alternate: ExpressionNode,
): ExpressionNode => {
  // Count serialized values as the snapshot input budget does. Memoize subtrees
  // so comparing a parent does not traverse its already measured children again.
  const counts = new WeakMap<object, number>();
  const size = (value: unknown): number => {
    if (value === null || typeof value !== "object") return 1;
    const cached = counts.get(value);
    if (cached !== undefined) return cached;
    const count = Object.values(value).reduce<number>((sum, child) => sum + size(child), 1);
    counts.set(value, count);
    return count;
  };
  const factor = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => {
    if (isDeepStrictEqual(a, b)) return a;
    const originalSize = 2 + size(test) + size(a) + size(b);
    if (a.kind === "ObjectLiteral" && b.kind === "ObjectLiteral" && a.entries.length === b.entries.length) {
      const entries = [];
      for (const [index, entry] of a.entries.entries()) {
        const other = b.entries[index];
        if (other?.key !== entry.key) break;
        entries.push({ key: entry.key, value: factor(entry.value, other.value) });
      }
      const candidate = { kind: "ObjectLiteral", entries } as const;
      if (entries.length === a.entries.length && size(candidate) < originalSize) return candidate;
    }
    if (a.kind === "ArrayLiteral" && b.kind === "ArrayLiteral" && a.elements.length === b.elements.length) {
      const elements = [];
      for (const [index, element] of a.elements.entries()) {
        const other = b.elements[index];
        if (other === undefined) break;
        elements.push(factor(element, other));
      }
      const candidate = { kind: "ArrayLiteral", elements } as const;
      if (elements.length === a.elements.length && size(candidate) < originalSize) return candidate;
    }
    // Each emitted test must have distinct node identities for snapshot rendering.
    return { kind: "Conditional", test: structuredClone(test), consequent: a, alternate: b };
  };
  return factor(consequent, alternate);
};

// A condition reads only recipe options, but names any Landofile scope so a misplaced read says so.
const CONDITION_SCOPES: ReadonlyArray<string> = [...LANDOFILE_EXPRESSION_SCOPES, "options"];

export const compileSourceCondition = (
  source: RecipeSource,
  when: string,
  path: readonly (string | number)[],
): Result.Result<ExpressionNode, RecipeCompileIssue> => {
  const fail = (message: string, suggestion?: string) =>
    Result.fail(recipeIssue("condition-invalid", path, message, suggestion));
  const parsed = parseExpressionEither(when.includes("{{") ? when : `{{ ${when} }}`, {
    filePath: `recipe:${source.id}`,
  });
  if (Result.isFailure(parsed)) return fail(parsed.failure.message);
  const admission = admitExpression(parsed.success, {
    knownScopes: CONDITION_SCOPES,
    admittedScopes: ["options"],
    helpers: "pure",
    shellParameters: "reject",
    secretReferences: "reject",
  });
  const [segment, ...rest] = parsed.success.segments;
  const single = segment?.kind === "InterpolationSegment" && rest.length === 0 ? segment : undefined;
  // A condition is one whole expression; text built around one is the composite cause.
  if (admission._tag === "Rejected" || single === undefined) {
    const { message, suggestion } = expressionCauseText(
      admission._tag === "Rejected" ? admission.causes[0] : { _tag: "Composite" },
      { knownScopes: CONDITION_SCOPES },
    );
    return fail(message, suggestion);
  }
  const members = expressionScopeMembers(single.expression, "options");
  if (!members.analyzable) return fail("Condition must select options by static name.");
  for (const name of members.members) {
    const option = source.options?.[name];
    if (!Object.hasOwn(source.options ?? {}, name) || option?.type === undefined)
      return fail(`Condition reads undeclared option '${name}'.`, recipeOptionSuggestion(source, name));
    if (option.type.kind === "secret") return fail(`Condition reads secret option '${name}'.`);
  }
  const reason = collectSnapshotTemplateViolations(single.expression)[0]?.reason;
  switch (reason) {
    case undefined:
      return Result.succeed(single.expression);
    case "depth-exceeded":
      return fail(
        `Condition exceeds the snapshot expression depth limit of ${SNAPSHOT_RENDER_BUDGET.maxDepth}.`,
      );
    case "helper-forbidden":
      return fail("Condition calls a helper not supported by snapshot templates.");
    case "template-scope":
      return fail("Condition reads a scope not supported by snapshot templates.");
    default:
      return reason satisfies never;
  }
};

type Path = readonly (string | number)[];

/**
 * One layer's config, checked independently of every other layer. Its schema decode is the
 * prerequisite for the merge-directive decode, materialization and expression checks;
 * the reserved-binding check stands alone.
 */
const prepareLayer = (
  source: RecipeSource,
  config: unknown,
  configPath: Path,
): Result.Result<ValueWithOrigins<Path>, RecipeCompileIssues> => {
  const reserved = containsReservedBinding(config)
    ? [recipeIssue("config-invalid", configPath, "Configuration contains a reserved binding.")]
    : [];
  const decodeFailure = (
    issue: SchemaIssue.Issue,
    input: unknown,
    authoredPath: (path: Path) => Path,
    fallback: string,
  ): Result.Result<never, RecipeCompileIssues> => {
    const [first, ...rest] = recipeSchemaIssues("config-invalid", issue, input, authoredPath, fallback);
    return Result.fail([first, ...rest, ...reserved]);
  };
  const authored = (path: Path) => [...configPath, ...path];
  const checked = Schema.decodeUnknownResult(LandofileAuthoringFragmentWire)(config, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (Result.isFailure(checked))
    return decodeFailure(checked.failure.issue, config, authored, "Recipe configuration is invalid.");
  const native = Schema.decodeUnknownResult(
    Schema.make<Schema.Codec<unknown>>(directiveMember(Schema.Unknown, false).ast),
  )(config, { errors: "all" });
  if (Result.isFailure(native))
    return decodeFailure(native.failure.issue, config, authored, "Configuration merge directive is invalid.");
  const value = withValueOrigins(native.success, authored);
  const materialized = mergeValuesWithOrigins(
    LandofileShape,
    withValueOrigins({}, () => configPath),
    value,
  );
  const origin = (path: Path) => valueOriginAt(materialized.origins, path).source;
  const json = Schema.decodeUnknownResult(LandofileSourceValue)(materialized.value, { errors: "all" });
  if (Result.isFailure(json))
    return decodeFailure(
      json.failure.issue,
      materialized.value,
      origin,
      "Materialized configuration is invalid.",
    );
  const issues = collectedIssues([...reserved, ...validateSourceConfig(source, json.success, origin)]);
  return issues === undefined ? Result.succeed(value) : Result.fail(issues);
};

// ==== Merge authored branches before emitting AST; evaluated data never re-enters this pass
export const compileSourceLayers = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  supplied: boolean,
): Result.Result<ExpressionNode, RecipeCompileIssues> => {
  const issues: RecipeCompileIssue[] = [];
  const conditionalCount = layers.filter((layer) => layer.when !== undefined).length;
  if (conditionalCount > Math.log2(RECIPE_SOURCE_VARIANT_BUDGET))
    issues.push(
      recipeIssue(
        "variant-budget",
        supplied ? ["configLayers"] : ["variants"],
        `${conditionalCount} conditional layers exceed the limit of ${Math.log2(RECIPE_SOURCE_VARIANT_BUDGET)} (${RECIPE_SOURCE_VARIANT_BUDGET} branches).`,
      ),
    );
  const prepared: { value: ValueWithOrigins<Path>; condition?: ExpressionNode }[] = [];
  for (const [index, layer] of layers.entries()) {
    const prefix: Path = supplied ? ["configLayers", index] : index === 0 ? [] : ["variants", index - 1];
    const value = prepareLayer(source, layer.config, [...prefix, "config"]);
    if (Result.isFailure(value)) issues.push(...value.failure);
    const condition =
      layer.when === undefined ? undefined : compileSourceCondition(source, layer.when, [...prefix, "when"]);
    if (condition !== undefined && Result.isFailure(condition)) issues.push(condition.failure);
    else if (Result.isSuccess(value))
      prepared.push({
        value: value.success,
        ...(condition === undefined ? {} : { condition: condition.success }),
      });
  }
  // Every branch is enumerated only once every layer is valid and the budget holds.
  const failed = collectedIssues(issues);
  if (failed !== undefined) return Result.fail(failed);
  const visit = (
    index: number,
    merged: ValueWithOrigins<Path>,
  ): Result.Result<ExpressionNode, RecipeCompileIssues> => {
    const layer = prepared[index];
    if (layer === undefined) {
      const json = Schema.decodeUnknownResult(LandofileSourceValue)(merged.value, { errors: "all" });
      const origin = (path: Path) => valueOriginAt(merged.origins, path).source;
      if (Result.isFailure(json))
        return Result.fail(
          recipeSchemaIssues(
            "config-invalid",
            json.failure.issue,
            merged.value,
            origin,
            "Composed configuration is not a valid source value.",
          ),
        );
      // Whether an include payload is read depends on the `when` this branch composes.
      const reads = collectedIssues([...validateReadIncludePayloads(source, json.success, origin)]);
      if (reads !== undefined) return Result.fail(reads);
      return Result.mapError(lowerSourceConfig(json.success), (issue): RecipeCompileIssues => [issue]);
    }
    const higher = mergeValuesWithOrigins(LandofileShape, merged, layer.value);
    if (layer.condition === undefined) return visit(index + 1, higher);
    const consequent = visit(index + 1, higher);
    if (Result.isFailure(consequent)) return consequent;
    const alternate = visit(index + 1, merged);
    if (Result.isFailure(alternate)) return alternate;
    return Result.succeed(factorConditional(layer.condition, consequent.success, alternate.success));
  };
  return visit(
    0,
    withValueOrigins({}, () => []),
  );
};

/**
 * Select a single branch with authored paths intact. The compiled snapshot loses those paths
 * when it lowers and factors branches. `undecided` holds the layers whose condition cannot be
 * evaluated here: the compiler drops a condition whose branches agree, so the render never asks
 * it, and a value such a layer sets has no trusted origin. An invalid layer returns undefined.
 */
export const selectedRecipeConfig = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  options: Readonly<Record<string, unknown>>,
): (ValueWithOrigins<Path> & { readonly undecided: readonly ValueOrigins<Path>[] }) | undefined => {
  let selected = withValueOrigins({}, (): Path => []);
  const undecided: ValueOrigins<Path>[] = [];
  for (const [index, layer] of layers.entries()) {
    const prefix: Path = ["configLayers", index];
    const value = prepareLayer(source, layer.config, [...prefix, "config"]);
    if (Result.isFailure(value)) return undefined;
    if (layer.when !== undefined) {
      const condition = compileSourceCondition(source, layer.when, [...prefix, "when"]);
      const test = Result.isFailure(condition)
        ? undefined
        : evaluateExpressionEither(condition.success, { options }, { budget: SNAPSHOT_RENDER_BUDGET });
      if (test === undefined || Result.isFailure(test)) {
        undecided.push(value.success.origins);
        continue;
      }
      if (!test.success) continue;
    }
    selected = mergeValuesWithOrigins(LandofileShape, selected, value.success);
  }
  return { ...selected, undecided };
};
