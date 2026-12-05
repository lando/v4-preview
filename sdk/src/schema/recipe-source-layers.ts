import { isDeepStrictEqual } from "node:util";
import { Result, Schema } from "effect";
import type { ExpressionNode } from "../expressions/ast.ts";
import { containsReservedBinding } from "../expressions/bindings.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import { expressionScopeMembers, expressionTouchesOnlyScopes } from "../expressions/scopes.ts";
import { mergeValuesWithOrigins } from "../landofile/overlay-merge.ts";
import { type ValueWithOrigins, withValueOrigins } from "../landofile/overlay-origins.ts";
import { validateSnapshotTemplate } from "../recipes/snapshot-template.ts";
import { LandofileShape } from "./landofile.ts";
import { LandofileAuthoringFragmentWire } from "./landofile-authoring.ts";
import { directiveMember } from "./landofile-directive-codec.ts";
import { LandofileSourceValue } from "./landofile-source.ts";
import type { RecipeConfigLayer, RecipeSource } from "./recipe-source.ts";
import { type RecipeSourceCompileError, recipeSourceFailure } from "./recipe-source-error.ts";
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
): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
  const parsed = parseExpressionEither(when.includes("{{") ? when : `{{ ${when} }}`, {
    filePath: `recipe:${source.id}`,
  });
  if (Result.isFailure(parsed) || !parsed.success.whole || parsed.success.segments.length !== 1)
    return Result.fail(recipeSourceFailure(source.id, "condition-invalid", ["when"]));
  const segment = parsed.success.segments[0];
  if (
    segment?.kind !== "InterpolationSegment" ||
    !expressionTouchesOnlyScopes(segment.expression, ["options"])
  )
    return Result.fail(recipeSourceFailure(source.id, "condition-invalid", ["when"]));
  const members = expressionScopeMembers(segment.expression, "options");
  if (
    !members.analyzable ||
    [...members.members].some((name) => {
      const option = source.options?.[name];
      return (
        !Object.hasOwn(source.options ?? {}, name) ||
        option?.type === undefined ||
        option.type.kind === "secret"
      );
    })
  )
    return Result.fail(recipeSourceFailure(source.id, "condition-invalid", ["when"]));
  const valid = validateSnapshotTemplate(source.id, { expression: segment.expression });
  return Result.isFailure(valid)
    ? Result.fail(recipeSourceFailure(source.id, "condition-invalid", ["when"]))
    : Result.succeed(segment.expression);
};

// ==== Merge authored branches before emitting AST; evaluated data never re-enters this pass
export const compileSourceLayers = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
  const conditionalCount = layers.filter((layer) => layer.when !== undefined).length;
  if (conditionalCount > Math.log2(RECIPE_SOURCE_VARIANT_BUDGET))
    return Result.fail(recipeSourceFailure(source.id, "variant-budget", ["variants"]));
  const prepared: { value: ValueWithOrigins<number>; condition?: ExpressionNode }[] = [];
  for (const [index, layer] of layers.entries()) {
    const checked = Schema.decodeUnknownResult(LandofileAuthoringFragmentWire)(layer.config, {
      onExcessProperty: "error",
    });
    if (Result.isFailure(checked) || containsReservedBinding(layer.config))
      return Result.fail(recipeSourceFailure(source.id, "config-invalid", ["configLayers", index, "config"]));
    const native = Schema.decodeUnknownResult(
      Schema.make<Schema.Codec<unknown>>(directiveMember(Schema.Unknown, false).ast),
    )(layer.config);
    if (Result.isFailure(native))
      return Result.fail(recipeSourceFailure(source.id, "config-invalid", ["configLayers", index]));
    const value = withValueOrigins(native.success, () => index);
    const materialized = mergeValuesWithOrigins(
      LandofileShape,
      withValueOrigins({}, () => -1),
      value,
    );
    const json = Schema.decodeUnknownResult(LandofileSourceValue)(materialized.value);
    if (Result.isFailure(json))
      return Result.fail(recipeSourceFailure(source.id, "config-invalid", ["configLayers", index]));
    const validated = validateSourceConfig(source, json.success);
    if (Result.isFailure(validated)) return Result.fail(validated.failure);
    if (layer.when === undefined) prepared.push({ value });
    else {
      const condition = compileSourceCondition(source, layer.when);
      if (Result.isFailure(condition)) return condition;
      prepared.push({ value, condition: condition.success });
    }
  }
  const visit = (
    index: number,
    merged: ValueWithOrigins<number>,
  ): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
    const layer = prepared[index];
    if (layer === undefined) {
      const json = Schema.decodeUnknownResult(LandofileSourceValue)(merged.value);
      return Result.isFailure(json)
        ? Result.fail(recipeSourceFailure(source.id, "config-invalid", ["config"]))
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
    withValueOrigins({}, () => -1),
  );
};
