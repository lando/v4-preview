import { Result } from "effect";
import { evaluateExpressionEither } from "../expressions/evaluator.ts";
import { mergeValuesWithOrigins } from "../landofile/overlay-merge.ts";
import { type ValueOrigins, type ValueWithOrigins, withValueOrigins } from "../landofile/overlay-origins.ts";
import { SNAPSHOT_RENDER_BUDGET } from "../recipes/snapshot-template.ts";
import { LandofileShape } from "./landofile.ts";
import type { RecipeConfigLayer, RecipeSource } from "./recipe-source.ts";
import { compileSourceCondition, prepareRecipeLayer } from "./recipe-source-layers.ts";

type Path = readonly (string | number)[];
type RecipeConfigSelection = ValueWithOrigins<Path> & { readonly undecided: readonly ValueOrigins<Path>[] };
type RecipeConfigSelector = (options: Readonly<Record<string, unknown>>) => RecipeConfigSelection | undefined;

/** Omit answers to prepare the authored layers once for repeated selections. */
export function selectedRecipeConfig(
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
): RecipeConfigSelector;
/**
 * Select a branch with authored paths intact, unlike the factored compiled snapshot. `undecided`
 * holds layers whose condition cannot be evaluated: the compiler can drop conditions whose branches
 * agree, but any value such a layer sets has no trusted origin. An invalid layer returns undefined.
 */
export function selectedRecipeConfig(
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  options: Readonly<Record<string, unknown>>,
): RecipeConfigSelection | undefined;
export function selectedRecipeConfig(
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  options?: Readonly<Record<string, unknown>>,
): RecipeConfigSelector | RecipeConfigSelection | undefined {
  const select = prepareRecipeConfigSelection(source, layers);
  return options === undefined ? select : select(options);
}

const prepareRecipeConfigSelection = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
): RecipeConfigSelector => {
  const prepared: {
    readonly value: ValueWithOrigins<Path>;
    readonly condition: ReturnType<typeof compileSourceCondition> | undefined;
  }[] = [];
  for (const [index, layer] of layers.entries()) {
    const prefix: Path = ["configLayers", index];
    const value = prepareRecipeLayer(source, layer.config, [...prefix, "config"]);
    if (Result.isFailure(value)) return () => undefined;
    const condition =
      layer.when === undefined ? undefined : compileSourceCondition(source, layer.when, [...prefix, "when"]);
    prepared.push({ value: value.success, condition });
  }
  return (options) => {
    let selected = withValueOrigins({}, (): Path => []);
    const undecided: ValueOrigins<Path>[] = [];
    for (const { value, condition } of prepared) {
      if (condition !== undefined) {
        const test = Result.isFailure(condition)
          ? undefined
          : evaluateExpressionEither(condition.success, { options }, { budget: SNAPSHOT_RENDER_BUDGET });
        if (test === undefined || Result.isFailure(test)) {
          undecided.push(value.origins);
          continue;
        }
        if (!test.success) continue;
      }
      selected = mergeValuesWithOrigins(LandofileShape, selected, value);
    }
    return { ...selected, undecided };
  };
};
