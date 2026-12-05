import { isDeepStrictEqual } from "node:util";
import { Result, Schema } from "effect";
import type { ExpressionNode } from "../expressions/ast.ts";
import { containsReservedBinding } from "../expressions/bindings.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import {
  expressionScopeMembers,
  expressionScopeRoots,
  expressionTouchesOnlyScopes,
} from "../expressions/scopes.ts";
import { mergeValuesWithOrigins } from "../landofile/overlay-merge.ts";
import { type ValueWithOrigins, valueOriginAt, withValueOrigins } from "../landofile/overlay-origins.ts";
import { SNAPSHOT_RENDER_BUDGET, collectSnapshotTemplateViolations } from "../recipes/snapshot-template.ts";
import { LandofileShape } from "./landofile.ts";
import { LandofileAuthoringFragmentWire } from "./landofile-authoring.ts";
import { directiveMember } from "./landofile-directive-codec.ts";
import { LandofileSourceValue } from "./landofile-source.ts";
import type { RecipeConfigLayer, RecipeSource } from "./recipe-source.ts";
import {
  type RecipeSourceCompileError,
  recipeOptionSuggestion,
  recipeSchemaFailure,
  recipeSourceFailure,
} from "./recipe-source-error.ts";
import { lowerSourceConfig, validateSourceConfig } from "./recipe-source-literals.ts";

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

export const compileSourceCondition = (
  source: RecipeSource,
  when: string,
  path: readonly (string | number)[],
): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
  const fail = (message: string, suggestion?: string) =>
    Result.fail(
      recipeSourceFailure(source.id, "condition-invalid", path, message, [
        { path, message, ...(suggestion === undefined ? {} : { suggestion }) },
      ]),
    );
  const parsed = parseExpressionEither(when.includes("{{") ? when : `{{ ${when} }}`, {
    filePath: `recipe:${source.id}`,
  });
  if (Result.isFailure(parsed)) return fail(parsed.failure.message);
  if (!parsed.success.whole || parsed.success.segments.length !== 1)
    return fail("Condition must be a single whole expression.");
  const segment = parsed.success.segments[0];
  if (segment?.kind !== "InterpolationSegment") return fail("Condition must be a single whole expression.");
  for (const scope of expressionScopeRoots(segment.expression))
    if (scope !== "options") return fail(`Condition cannot read scope '${scope}'; only options are allowed.`);
  if (!expressionTouchesOnlyScopes(segment.expression, ["options"]))
    return fail("Condition must call only statically known pure helpers.");
  const members = expressionScopeMembers(segment.expression, "options");
  if (!members.analyzable) return fail("Condition must select options by static name.");
  for (const name of members.members) {
    const option = source.options?.[name];
    if (!Object.hasOwn(source.options ?? {}, name) || option?.type === undefined)
      return fail(`Condition reads undeclared option '${name}'.`, recipeOptionSuggestion(source, name));
    if (option.type.kind === "secret") return fail(`Condition reads secret option '${name}'.`);
  }
  const reason = collectSnapshotTemplateViolations(segment.expression)[0]?.reason;
  switch (reason) {
    case undefined:
      return Result.succeed(segment.expression);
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

// ==== Merge authored branches before emitting AST; evaluated data never re-enters this pass
export const compileSourceLayers = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  supplied: boolean,
): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
  const conditionalCount = layers.filter((layer) => layer.when !== undefined).length;
  if (conditionalCount > Math.log2(RECIPE_SOURCE_VARIANT_BUDGET))
    return Result.fail(
      recipeSourceFailure(
        source.id,
        "variant-budget",
        supplied ? ["configLayers"] : ["variants"],
        `${conditionalCount} conditional layers exceed the limit of ${Math.log2(RECIPE_SOURCE_VARIANT_BUDGET)} (${RECIPE_SOURCE_VARIANT_BUDGET} branches).`,
      ),
    );
  type Path = readonly (string | number)[];
  const prepared: { value: ValueWithOrigins<Path>; condition?: ExpressionNode }[] = [];
  for (const [index, layer] of layers.entries()) {
    const prefix: Path = supplied ? ["configLayers", index] : index === 0 ? [] : ["variants", index - 1];
    const configPath = [...prefix, "config"];
    const checked = Schema.decodeUnknownResult(LandofileAuthoringFragmentWire)(layer.config, {
      onExcessProperty: "error",
    });
    if (Result.isFailure(checked))
      return Result.fail(
        recipeSchemaFailure(
          source.id,
          "config-invalid",
          checked.failure.issue,
          layer.config,
          (path) => [...configPath, ...path],
          "Recipe configuration is invalid.",
        ),
      );
    if (containsReservedBinding(layer.config))
      return Result.fail(
        recipeSourceFailure(
          source.id,
          "config-invalid",
          configPath,
          "Configuration contains a reserved binding.",
        ),
      );
    const native = Schema.decodeUnknownResult(
      Schema.make<Schema.Codec<unknown>>(directiveMember(Schema.Unknown, false).ast),
    )(layer.config);
    if (Result.isFailure(native))
      return Result.fail(
        recipeSchemaFailure(
          source.id,
          "config-invalid",
          native.failure.issue,
          layer.config,
          (path) => [...configPath, ...path],
          "Configuration merge directive is invalid.",
        ),
      );
    const value = withValueOrigins(native.success, (path) => [...configPath, ...path]);
    const materialized = mergeValuesWithOrigins(
      LandofileShape,
      withValueOrigins({}, () => configPath),
      value,
    );
    const json = Schema.decodeUnknownResult(LandofileSourceValue)(materialized.value);
    if (Result.isFailure(json))
      return Result.fail(
        recipeSchemaFailure(
          source.id,
          "config-invalid",
          json.failure.issue,
          materialized.value,
          (path) => valueOriginAt(materialized.origins, path).source,
          "Materialized configuration is invalid.",
        ),
      );
    const validated = validateSourceConfig(
      source,
      json.success,
      (path) => valueOriginAt(materialized.origins, path).source,
    );
    if (Result.isFailure(validated)) return Result.fail(validated.failure);
    if (layer.when === undefined) prepared.push({ value });
    else {
      const condition = compileSourceCondition(source, layer.when, [...prefix, "when"]);
      if (Result.isFailure(condition)) return condition;
      prepared.push({ value, condition: condition.success });
    }
  }
  const visit = (
    index: number,
    merged: ValueWithOrigins<Path>,
  ): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
    const layer = prepared[index];
    if (layer === undefined) {
      const json = Schema.decodeUnknownResult(LandofileSourceValue)(merged.value);
      return Result.isFailure(json)
        ? Result.fail(
            recipeSchemaFailure(
              source.id,
              "config-invalid",
              json.failure.issue,
              merged.value,
              (path) => valueOriginAt(merged.origins, path).source,
              "Composed configuration is not a valid source value.",
            ),
          )
        : lowerSourceConfig(source.id, json.success);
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
