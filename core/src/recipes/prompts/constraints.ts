import {
  evaluateExpressionEither,
  evaluateTemplateEither,
  expressionScopeMembers,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import type { PromptAnswer, RecipePrompt, RecipePromptChoice } from "@lando/sdk/schema";
import { Result } from "effect";

type ChoiceScalar = string | number | boolean;

const CONSTRAINT_EVAL_BUDGET = {
  maxSteps: 10000,
  maxDepth: 64,
  maxOutputBytes: 65536,
  maxCollectionSize: 1000,
} as const;

const isChoiceArray = (value: PromptAnswer): value is readonly ChoiceScalar[] => Array.isArray(value);

const choiceValue = (choice: RecipePromptChoice): ChoiceScalar =>
  typeof choice === "object" ? choice.value : choice;

type ConditionOutcome =
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly message: string };

const evaluateCondition = (
  when: string,
  options: Readonly<Record<string, PromptAnswer>>,
): ConditionOutcome => {
  const source = when.includes("{{") ? when : `{{ ${when} }}`;
  const parsed = parseExpressionEither(source, { filePath: "recipe:option-constraint" });
  if (Result.isFailure(parsed)) return { ok: false, message: "Invalid option constraint condition." };
  const [segment, ...rest] = parsed.success.segments;
  if (segment?.kind !== "InterpolationSegment" || rest.length > 0) {
    return { ok: false, message: "Invalid option constraint condition." };
  }
  const evaluated = evaluateExpressionEither(
    segment.expression,
    { options },
    { budget: CONSTRAINT_EVAL_BUDGET },
  );
  if (Result.isFailure(evaluated)) {
    return { ok: false, message: "Option constraint condition failed to evaluate." };
  }
  if (typeof evaluated.success !== "boolean") {
    return { ok: false, message: "Option constraint condition must resolve to a boolean." };
  }
  return { ok: true, value: evaluated.success };
};

export const constraintRuleReferencedOptions = (when: string): ReadonlySet<string> => {
  const referenced = new Set<string>();
  const source = when.includes("{{") ? when : `{{ ${when} }}`;
  const parsed = parseExpressionEither(source, { filePath: "recipe:option-constraint" });
  if (Result.isFailure(parsed)) return referenced;
  const [segment] = parsed.success.segments;
  if (segment?.kind !== "InterpolationSegment") return referenced;
  for (const name of expressionScopeMembers(segment.expression, "options").members) referenced.add(name);
  return referenced;
};

export const constraintReferencedOptions = (
  prompt: Pick<RecipePrompt, "constraints">,
): ReadonlySet<string> => {
  const referenced = new Set<string>();
  for (const rule of prompt.constraints ?? []) {
    for (const name of constraintRuleReferencedOptions(rule.when)) referenced.add(name);
  }
  return referenced;
};

const renderMessage = (
  template: string | undefined,
  value: ChoiceScalar,
  options: Readonly<Record<string, PromptAnswer>>,
): string => {
  if (template === undefined) {
    return `Choice ${JSON.stringify(value)} is not compatible with earlier answers.`;
  }
  if (!template.includes("{{")) return template;
  const parsed = parseExpressionEither(template, { filePath: "recipe:option-constraint-message" });
  if (Result.isFailure(parsed)) return template;
  const rendered = evaluateTemplateEither(parsed.success, { options }, { budget: CONSTRAINT_EVAL_BUDGET });
  return Result.isSuccess(rendered) ? String(rendered.success) : template;
};

export type EvaluatedPromptConstraints =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid"; readonly message: string }
  | {
      readonly kind: "ok";
      readonly prompt: RecipePrompt;
      readonly excluded: ReadonlyMap<ChoiceScalar, string>;
    };

export const evaluatePromptConstraints = (
  prompt: RecipePrompt,
  resolved: Readonly<Record<string, PromptAnswer>>,
): EvaluatedPromptConstraints => {
  if (prompt.constraints === undefined || prompt.constraints.length === 0 || prompt.choices === undefined) {
    return { kind: "ok", prompt, excluded: new Map() };
  }
  const excluded = new Map<ChoiceScalar, string>();
  for (const rule of prompt.constraints) {
    const outcome = evaluateCondition(rule.when, resolved);
    if (!outcome.ok) return { kind: "invalid", message: outcome.message };
    if (!outcome.value) continue;
    for (const value of rule.exclude) {
      if (!excluded.has(value)) excluded.set(value, renderMessage(rule.message, value, resolved));
    }
  }
  if (excluded.size === 0) return { kind: "ok", prompt, excluded };
  const choices = prompt.choices.filter((choice) => !excluded.has(choiceValue(choice)));
  if (choices.length === 0) return { kind: "empty" };
  let effectiveDefault = prompt.default;
  if (effectiveDefault !== undefined) {
    if (isChoiceArray(effectiveDefault)) {
      const filtered = effectiveDefault.filter((item) => !excluded.has(item));
      const minItems = prompt.validate?.minItems;
      effectiveDefault = minItems !== undefined && filtered.length < minItems ? undefined : filtered;
    } else if (excluded.has(effectiveDefault)) {
      const fallback = choices[0];
      effectiveDefault = fallback === undefined ? undefined : choiceValue(fallback);
    }
  }
  const { default: _previousDefault, ...restPrompt } = prompt;
  const effectivePrompt: RecipePrompt = {
    ...restPrompt,
    choices,
    ...(effectiveDefault === undefined ? {} : { default: effectiveDefault }),
  };
  return { kind: "ok", prompt: effectivePrompt, excluded };
};

export const excludedAnswerMessage = (
  value: PromptAnswer,
  excluded: ReadonlyMap<ChoiceScalar, string>,
): string | undefined => {
  if (excluded.size === 0) return undefined;
  if (isChoiceArray(value)) {
    for (const item of value) {
      const message = excluded.get(item);
      if (message !== undefined) return message;
    }
    return undefined;
  }
  return excluded.get(value);
};
