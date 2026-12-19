import { isDeepStrictEqual } from "node:util";
import { RECIPE_SOURCE_VARIANT_BUDGET as budget } from "@lando/sdk/recipes";
import type { RecipeOptionType, RecipeOptionValue, RecipeSnapshot } from "@lando/sdk/schema";

// One extra entry distinguishes exactly-at-budget from truncated, without constructing
// the full product. Index zero always selects the defaults when they exist.
function* combinations<T>(domains: readonly (readonly T[])[]) {
  const count = domains.reduce((n, choices) => Math.min(budget + 1, n * choices.length), 1);
  for (let i = 0; i < count; i++) {
    let index = i;
    yield domains.map((choices) => {
      const choice = choices[index % choices.length] as T;
      index = Math.floor(index / choices.length);
      return choice;
    });
  }
}

const finiteValues = (type: RecipeOptionType): readonly RecipeOptionValue[] | undefined => {
  switch (type.kind) {
    case "optional":
      return finiteValues(type.inner);
    case "boolean":
      return [false, true];
    case "enum":
      return type.values.slice(0, budget + 1);
    case "string":
      return undefined;
    case "number": {
      if (type.min === undefined || type.max === undefined) return undefined;
      if (type.min === type.max && Number.isFinite(type.min)) return [type.min];
      const first = Math.ceil(type.min);
      const last = Math.floor(type.max);
      if (!type.integer || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined;
      return Array.from({ length: Math.min(last - first + 1, budget + 1) }, (_, i) => first + i);
    }
    case "array": {
      if (type.maxItems === 0) return [[]];
      if (type.maxItems === undefined || type.maxItems > budget) return undefined;
      const items = finiteValues(type.items);
      if (!items) return undefined;
      const arrays: RecipeOptionValue[] = [];
      for (let size = type.minItems ?? 0; size <= type.maxItems; size++) {
        for (const values of combinations(Array.from({ length: size }, () => items))) {
          arrays.push(values.flat());
          if (arrays.length > budget) return arrays;
        }
      }
      return arrays;
    }
  }
};

export const variantAnswers = (
  { optionTypes, defaults }: Pick<RecipeSnapshot, "optionTypes" | "defaults">,
  missing: readonly string[],
) => {
  const fixedOptions: string[] = [];
  const names = Object.keys(optionTypes);
  const domains = Object.entries(optionTypes).map(([name, type]) => {
    const values = finiteValues(type);
    const initial = Object.hasOwn(defaults, name) ? defaults[name] : undefined;
    if (!values) fixedOptions.push(name);
    if (initial === undefined && type.kind !== "optional") return values ?? [];
    return [initial, ...(values ?? []).filter((value) => !isDeepStrictEqual(value, initial))];
  });
  // Secret prompts have no ordinary option descriptor. Never synthesize their answers.
  if (missing.some((name) => !Object.hasOwn(optionTypes, name)))
    return { answers: [], fixedOptions, truncated: false };
  const answers: Record<string, RecipeOptionValue>[] = [];
  let truncated = false;
  let index = 0;
  for (const values of combinations(domains)) {
    if (index++ === budget) {
      truncated = true;
      break;
    }
    if (index === 1 && missing.length === 0) continue;
    answers.push(
      Object.fromEntries(
        names.flatMap((name, i) => (values[i] === undefined ? [] : [[name, values[i]] as const])),
      ),
    );
  }
  return { answers, fixedOptions, truncated };
};
