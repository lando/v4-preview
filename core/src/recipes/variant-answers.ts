import { isDeepStrictEqual } from "node:util";
import { expressionScopeMembers, parseExpressionEither } from "@lando/sdk/expressions";
import type {
  PromptAnswer,
  RecipeOptionType,
  RecipeOptionValue,
  RecipePrompt,
  RecipeSnapshot,
} from "@lando/sdk/schema";
import { Result } from "effect";
import { evaluatePromptConstraints, excludedAnswerMessage } from "./prompts/constraints.ts";

// Bound complete candidate lint runs, independently of the number of compiled layers.
const budget = 256;
// Cap raw candidate scans when dense constraints filter many combinations.
const maxConstraintScan = budget * 64;

// One extra entry distinguishes exactly-at-budget from truncated, without constructing
// the full product.
const boundedCombinationCount = (domains: readonly (readonly unknown[])[], cap = budget + 1) =>
  domains.reduce((n, choices) => Math.min(cap, n * choices.length), 1);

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

const addConditionSelectors = (
  conditions: readonly string[],
  scope: "recipe" | "options",
  selectors: Set<string>,
): void => {
  for (const when of conditions) {
    const source = when.includes("{{") ? when : `{{ ${when} }}`;
    const parsed = parseExpressionEither(source, { filePath: "recipe" });
    if (Result.isSuccess(parsed)) {
      for (const key of expressionScopeMembers(parsed.success, scope).members) selectors.add(key);
    }
  }
};

type ConstraintStatus = "ok" | "excluded" | "dead-end";

const toAnswerRecord = (
  names: readonly string[],
  values: readonly (RecipeOptionValue | undefined)[],
): Record<string, RecipeOptionValue> =>
  Object.fromEntries(
    names.flatMap((name, i) => (values[i] === undefined ? [] : [[name, values[i]] as const])),
  );

const classifyCandidate = (
  candidate: Readonly<Record<string, RecipeOptionValue>>,
  prompts: readonly RecipePrompt[],
): ConstraintStatus => {
  const promptNames = new Set(prompts.map(({ name }) => name));
  const resolved: Record<string, PromptAnswer> = Object.fromEntries(
    Object.entries(candidate).filter(([name]) => !promptNames.has(name)),
  );
  for (const prompt of prompts) {
    const evaluated = evaluatePromptConstraints(prompt, resolved);
    if (evaluated.kind === "empty" || evaluated.kind === "invalid") return "dead-end";
    if (!Object.hasOwn(candidate, prompt.name)) continue;
    const value = candidate[prompt.name];
    if (value === undefined) continue;
    if (excludedAnswerMessage(value, evaluated.excluded) !== undefined) return "excluded";
    resolved[prompt.name] = value;
  }
  return "ok";
};

const promoteDependentDefaults = (
  candidate: Record<string, RecipeOptionValue>,
  prompts: readonly RecipePrompt[],
  optionTypes: Readonly<Record<string, RecipeOptionType>>,
  fixedName: string | undefined,
): Record<string, RecipeOptionValue> => {
  const promptNames = new Set(prompts.map(({ name }) => name));
  const resolved: Record<string, PromptAnswer> = Object.fromEntries(
    Object.entries(candidate).filter(([name]) => !promptNames.has(name)),
  );
  const next: Record<string, RecipeOptionValue> = { ...candidate };
  for (const prompt of prompts) {
    const evaluated = evaluatePromptConstraints(prompt, resolved);
    if (evaluated.kind === "empty" || evaluated.kind === "invalid") return next;
    if (!Object.hasOwn(next, prompt.name)) continue;
    const value = next[prompt.name];
    if (value === undefined) continue;
    if (prompt.name !== fixedName && excludedAnswerMessage(value, evaluated.excluded) !== undefined) {
      if (evaluated.prompt.default !== undefined) {
        next[prompt.name] = evaluated.prompt.default;
        resolved[prompt.name] = evaluated.prompt.default;
      } else if (optionTypes[prompt.name]?.kind === "optional") {
        delete next[prompt.name];
      }
      continue;
    }
    resolved[prompt.name] = value;
  }
  return next;
};

// Only the order changes under pressure. Start with the default (or first complete
// answer), then change each option in isolation before spending the rest on
// combinations. Options read by conditions vary fastest in the product.
function* prioritized<T>(
  names: string[],
  domains: (readonly T[])[],
  conditions: readonly string[],
  constraintConditions: readonly string[],
  scanLimit: number,
) {
  const count = boundedCombinationCount(domains, scanLimit + 1);
  if (count <= budget) {
    yield* combinations(domains, count);
    return;
  }
  const selectors = new Set<string>();
  addConditionSelectors(conditions, "recipe", selectors);
  addConditionSelectors(constraintConditions, "options", selectors);
  const order = names
    .map((name, index) => ({ index, selector: selectors.has(name), size: domains[index]?.length ?? 0 }))
    .sort((a, b) => Number(b.selector) - Number(a.selector) || a.size - b.size);
  const first = domains.map((domain) => domain[0]);
  yield { values: first, changedIndex: undefined as number | undefined };
  for (const { index, size } of order) {
    for (let choice = 1; choice < size; choice++)
      yield { values: first.with(index, domains[index]?.[choice]), changedIndex: index };
  }
  // Skip exactly the index vectors already visited. Distinct answer sets are
  // linted independently, even when they produce identical file contents.
  const limit = Math.min(count - 1, scanLimit);
  for (let i = 1; i <= limit; i++) {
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
    if (changed > 1) yield { values, changedIndex: undefined as number | undefined };
  }
}

export const variantAnswers = (
  { optionTypes, defaults }: Pick<RecipeSnapshot, "optionTypes" | "defaults">,
  missing: readonly string[],
  conditions: readonly string[] = [],
  prompts: readonly RecipePrompt[] = [],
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
  const constraintConditions = prompts.flatMap((prompt) =>
    (prompt.constraints ?? []).map((rule) => rule.when),
  );
  const hasConstraints = constraintConditions.length > 0;
  const answers: Record<string, RecipeOptionValue>[] = [];
  let truncated = false;
  if (!hasConstraints) {
    let index = 0;
    for (const entry of prioritized(names, domains, conditions, [], budget)) {
      const values = Array.isArray(entry) ? entry : entry.values;
      if (index++ === budget) {
        truncated = true;
        break;
      }
      if (index === 1 && missing.length === 0) continue;
      answers.push(toAnswerRecord(names, values));
    }
    return { answers, fixedOptions, truncated };
  }

  const seen = new Set<string>();
  const defaultRecord =
    missing.length === 0
      ? promoteDependentDefaults(
          toAnswerRecord(
            names,
            domains.map((domain) => domain[0]),
          ),
          prompts,
          optionTypes,
          undefined,
        )
      : undefined;
  if (defaultRecord !== undefined) seen.add(JSON.stringify(defaultRecord));
  let admitted = defaultRecord === undefined ? 0 : 1;
  const totalProduct = boundedCombinationCount(domains, maxConstraintScan + 1);
  let scanned = 0;
  for (const entry of prioritized(names, domains, conditions, constraintConditions, maxConstraintScan)) {
    scanned += 1;
    const values = Array.isArray(entry) ? entry : entry.values;
    const changedIndex = Array.isArray(entry) ? undefined : entry.changedIndex;
    const raw = toAnswerRecord(names, values);
    const candidate =
      changedIndex !== undefined
        ? promoteDependentDefaults(raw, prompts, optionTypes, names[changedIndex])
        : raw;
    if (classifyCandidate(candidate, prompts) === "excluded") continue;
    const key = JSON.stringify(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    if (admitted++ === budget) {
      truncated = true;
      break;
    }
    answers.push(candidate);
  }
  if (!truncated && totalProduct > maxConstraintScan && scanned >= maxConstraintScan) {
    truncated = true;
  }
  return { answers, fixedOptions, truncated };
};
