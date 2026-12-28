import { Result } from "effect";
import { evaluateTemplateEither } from "../expressions/evaluator.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import { normalizeEnvironmentSites } from "../landofile/normalize-environment-sites.ts";
import { isPlainRecord, mergeLandofiles } from "../landofile/overlay-merge.ts";
import {
  decodeLandofileSourceValue,
  encodeLandofileSourceValue,
} from "../schema/landofile-directive-codec.ts";
import { SNAPSHOT_RENDER_BUDGET } from "./snapshot-render.ts";

type Mapping = Record<string, unknown>;
type RecipeOptions = Readonly<Record<string, unknown>>;

/** `undefined` when recipe options alone cannot decide the condition. */
const conditionValue = (when: unknown, options: RecipeOptions): boolean | undefined => {
  if (when === undefined) return true;
  if (typeof when !== "string") return typeof when === "boolean" ? when : undefined;
  const evaluated = Result.flatMap(parseExpressionEither(when, { filePath: "recipe" }), (template) =>
    evaluateTemplateEither(template, { recipe: options }, { budget: SNAPSHOT_RENDER_BUDGET }),
  );
  return Result.isSuccess(evaluated) && typeof evaluated.success === "boolean"
    ? evaluated.success
    : undefined;
};

/** One file's base followed by each config its options select, in merge order with directives intact. */
const selectedConfigs = (
  layer: Readonly<Mapping>,
  options: RecipeOptions,
  undecidable: "reject" | "skip",
): Result.Result<readonly Mapping[], string> => {
  const { variants = [], ...base } = layer;
  if (!Array.isArray(variants)) return Result.fail("Expected a list of recipe variants.");
  const configs: Mapping[] = [base];
  for (const [index, entry] of variants.entries()) {
    if (!isPlainRecord(entry) || !isPlainRecord(entry.config))
      return Result.fail(`Expected a mapping at variants[${index}].config.`);
    const selected = conditionValue(entry.when, options);
    if (selected === undefined && undecidable === "reject")
      return Result.fail(`variants[${index}].when must resolve to a boolean.`);
    if (selected === true) configs.push(entry.config);
  }
  return Result.succeed(configs);
};

/** Lists and maps of assignments merge by name first, so only the merged entries have to be valid. */
const mergeConfigs = (configs: readonly Mapping[]): Result.Result<Mapping, string> => {
  let error: string | undefined;
  const { value } = normalizeEnvironmentSites(
    { value: mergeLandofiles(configs), origins: { source: undefined, deleted: false, children: new Map() } },
    ({ path, invalid }) => {
      error ??= `${path.join(".")}[${invalid[0]}] requires a nonreserved KEY=value.`;
    },
  );
  if (error !== undefined) return Result.fail(error);
  return isPlainRecord(value) ? Result.succeed(value) : Result.fail("Expected a recipe mapping.");
};

/** Static view for init review and legacy translation. Never evaluate the payload's Landofile expressions. */
export const selectRecipeVariants = (
  fragment: unknown,
  options: Readonly<Record<string, unknown>>,
): Result.Result<Record<string, unknown>, string> => {
  const decoded = decodeLandofileSourceValue(fragment);
  if (!isPlainRecord(decoded)) return Result.fail("Expected a recipe mapping.");
  return Result.flatMap(selectedConfigs(decoded, options, "reject"), (configs) =>
    Result.flatMap(mergeConfigs(configs), (merged) => {
      const selected = encodeLandofileSourceValue(merged);
      return isPlainRecord(selected) ? Result.succeed(selected) : Result.fail("Expected a recipe mapping.");
    }),
  );
};

/**
 * The document that native layers resolve to, with each layer's variants selected by the recipe
 * options the layers merge to. A condition those options cannot decide, such as one that reads
 * `env`, counts as not selected.
 */
export const mergeRecipeLayers = (
  layers: readonly Readonly<Mapping>[],
): Result.Result<Record<string, unknown>, string> => {
  const { recipe } = mergeLandofiles(layers);
  const options = isPlainRecord(recipe) && isPlainRecord(recipe.options) ? recipe.options : {};
  const configs: Mapping[] = [];
  for (const layer of layers) {
    const selected = selectedConfigs(layer, options, "skip");
    if (Result.isFailure(selected)) return Result.fail(selected.failure);
    configs.push(...selected.success);
  }
  return mergeConfigs(configs);
};
