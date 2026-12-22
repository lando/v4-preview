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

/** Static view for init review and legacy translation. Never evaluate the payload's Landofile expressions. */
export const selectRecipeVariants = (
  fragment: unknown,
  options: Readonly<Record<string, unknown>>,
): Result.Result<Record<string, unknown>, string> => {
  const decoded = decodeLandofileSourceValue(fragment);
  if (!isPlainRecord(decoded)) return Result.fail("Expected a recipe mapping.");
  const { variants = [], ...base } = decoded;
  if (!Array.isArray(variants)) return Result.fail("Expected a list of recipe variants.");
  const layers = [base];
  for (const [index, entry] of variants.entries()) {
    if (!isPlainRecord(entry) || !isPlainRecord(entry.config))
      return Result.fail(`Expected a mapping at variants[${index}].config.`);
    let when: unknown = entry.when;
    if (typeof when === "string") {
      const parsed = parseExpressionEither(when, { filePath: "recipe" });
      const evaluated = Result.flatMap(parsed, (template) =>
        evaluateTemplateEither(template, { recipe: options }, { budget: SNAPSHOT_RENDER_BUDGET }),
      );
      when = Result.isSuccess(evaluated) ? evaluated.success : undefined;
    }
    if (entry.when !== undefined && typeof when !== "boolean")
      return Result.fail(`variants[${index}].when must resolve to a boolean.`);
    if (when !== false) layers.push(entry.config);
  }
  const normalized = [];
  for (const layer of layers) {
    let error: string | undefined;
    const { value } = normalizeEnvironmentSites(
      { value: layer, origins: { source: undefined, deleted: false, children: new Map() } },
      ({ path, invalid }) => {
        error ??= `${path.join(".")}[${invalid[0]}] requires a nonreserved KEY=value.`;
      },
    );
    if (error) return Result.fail(error);
    if (!isPlainRecord(value)) return Result.fail("Expected a recipe mapping.");
    normalized.push(value);
  }
  const selected = encodeLandofileSourceValue(mergeLandofiles(normalized));
  return isPlainRecord(selected) ? Result.succeed(selected) : Result.fail("Expected a recipe mapping.");
};
