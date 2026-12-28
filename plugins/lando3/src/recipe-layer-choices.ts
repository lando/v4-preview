import {
  containsExpressionOpener,
  evaluateTemplateEither,
  expressionScopeMembers,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { SNAPSHOT_RENDER_BUDGET } from "@lando/sdk/recipes";
import type { V4Wire } from "./lowering-contract.ts";

export const mapping = (value: unknown): V4Wire => (isPlainRecord(value) ? value : {});

export const recipeOptionsForLayers = (layers: readonly V4Wire[]): V4Wire =>
  mapping(mapping(mergeLandofiles(layers).recipe).options);

export const recipeReads = (value: unknown) => {
  if (typeof value !== "string" || !containsExpressionOpener(value)) return undefined;
  const parsed = parseLandofileValueEither(value, { filePath: "recipe conversion" });
  return parsed._tag === "Success" ? expressionScopeMembers(parsed.success, "recipe") : undefined;
};

/** `undefined` when recipe options alone do not decide the value. */
export const recipeValue = (value: unknown, options: V4Wire): unknown => {
  if (typeof value !== "string") return value;
  const parsed = parseLandofileValueEither(value, { filePath: "established recipe" });
  if (parsed._tag === "Failure" || !expressionTouchesOnlyScopes(parsed.success, ["recipe"])) return undefined;
  const result = evaluateTemplateEither(
    parsed.success,
    { recipe: options },
    { budget: SNAPSHOT_RENDER_BUDGET },
  );
  return result._tag === "Success" ? result.success : undefined;
};

export function* recipeLayerChoices({ variants, ...base }: V4Wire, options: V4Wire) {
  yield { fragment: base, selected: true, when: undefined };
  if (!Array.isArray(variants)) return;
  for (const entry of variants) {
    if (!isPlainRecord(entry) || !isPlainRecord(entry.config)) continue;
    const when = entry.when === undefined ? true : recipeValue(entry.when, options);
    if (when !== false) yield { fragment: entry.config, selected: when === true, when: entry.when };
  }
}
