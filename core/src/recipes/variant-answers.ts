import { isDeepStrictEqual } from "node:util";
import { expressionScopeMembers, parseExpressionEither } from "@lando/sdk/expressions";
import type { RecipeOptionType, RecipeOptionValue, RecipeSnapshot } from "@lando/sdk/schema";
import { Result } from "effect";

// Bound complete candidate lint runs, independently of the number of compiled layers.
const budget = 256;

// One extra entry distinguishes exactly-at-budget from truncated, without constructing
// the full product.
const boundedCombinationCount = (domains: readonly (readonly unknown[])[]) =>
  domains.reduce((n, choices) => Math.min(budget + 1, n * choices.length), 1);

function* combinations<T>(domains: readonly (readonly T[])[], count = boundedCombinationCount(domains)) {
  for (let i = 0; i < count; i++) {
    let index = i;
    yield domains.map((choices) => {
      const choice = choices[index % choices.length] as T;
      index = Math.floor(index / choices.length);
      return choice;
    });
  }
}

export const finiteValues = (type: RecipeOptionType): readonly RecipeOptionValue[] | undefined => {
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

// Only the order changes under pressure. Start with the default (or first complete
// answer), then change each option in isolation before spending the rest on
// combinations. Options read by conditions vary fastest in the product.
function* prioritized<T>(names: string[], domains: (readonly T[])[], conditions: readonly string[]) {
  const count = boundedCombinationCount(domains);
  if (count <= budget) {
    yield* combinations(domains, count);
    return;
  }
  const selectors = new Set<string>();
  for (const when of conditions) {
    const parsed = parseExpressionEither(when, {
      filePath: "recipe",
    });
    if (Result.isSuccess(parsed)) {
      for (const key of expressionScopeMembers(parsed.success, "recipe").members) selectors.add(key);
    }
  }
  const order = names
    .map((name, index) => ({ index, selector: selectors.has(name), size: domains[index]?.length ?? 0 }))
    .sort((a, b) => Number(b.selector) - Number(a.selector) || a.size - b.size);
  const first = domains.map((domain) => domain[0]);
  yield first;
  for (const { index, size } of order) {
    for (let choice = 1; choice < size; choice++) yield first.with(index, domains[index]?.[choice]);
  }
  // Skip exactly the index vectors already visited. Distinct answer sets are
  // linted independently, even when they produce identical file contents.
  for (let i = 1; i <= budget; i++) {
    const values = [...first];
    let remaining = i;
    let changed = 0;
    for (const { index, size } of order) {
      const choice = remaining % size;
      if (choice !== 0) changed++;
      values[index] = domains[index]?.[choice];
      remaining = Math.floor(remaining / size);
      if (remaining === 0) break;
    }
    if (changed > 1) yield values;
  }
}

export const variantAnswers = (
  { optionTypes, defaults }: Pick<RecipeSnapshot, "optionTypes" | "defaults">,
  missing: readonly string[],
  conditions: readonly string[] = [],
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
  for (const values of prioritized(names, domains, conditions)) {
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
