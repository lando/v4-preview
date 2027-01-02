import { data } from "@actions/expressions";
import { isMapping } from "@actions/workflow-parser";
import type { MappingToken, TemplateToken } from "@actions/workflow-parser/templates/tokens/index";
import { Effect, Predicate } from "effect";
import {
  type ContextFacts,
  type ContextSite,
  type Deferred,
  deferTemplate,
  evaluateContextTemplate,
} from "../contexts/index.ts";
import { type LanguageError, UnavailableContext, languageError } from "../language/errors.ts";
import { tokenSource } from "../language/template.ts";
import { jobLimits } from "./compatibility.ts";
import { type PlanningError, planningError } from "./errors.ts";
import type { MatrixValue } from "./matrix.ts";

// Shared by the scheduler and static intent: one reading of each job field, never two.
export type Decision<A> = { readonly kind: "known"; readonly value: A } | Deferred;
export interface Strategy {
  readonly matrix?: MatrixValue;
  readonly failFast: boolean;
  /** The authored limit, before any local slot cap. */
  readonly maxParallel?: number;
}
export interface Runner {
  readonly labels: readonly string[];
  readonly group?: string;
}
export interface LegFields {
  readonly runner: Decision<Runner>;
  readonly timeoutMinutes: Decision<number>;
  readonly continueOnError: Decision<boolean>;
}

// Preserve evaluator numbers until the destination field applies its own validation.
const plainValue = (value: data.ExpressionData): MatrixValue => {
  if (value instanceof data.Null) return null;
  if (
    value instanceof data.StringData ||
    value instanceof data.NumberData ||
    value instanceof data.BooleanData
  )
    return value.value;
  if (value instanceof data.Array) return value.values().map(plainValue);
  return Object.fromEntries(value.pairs().map(({ key, value }) => [key, plainValue(value)]));
};

/** Evaluate one job field; an absent field is a known `null`. */
export const evaluateField = Effect.fnUntraced(function* (
  token: TemplateToken | undefined,
  site: ContextSite,
  facts: ContextFacts,
  file: string,
) {
  if (token === undefined) return { kind: "known" as const, value: null } satisfies Decision<MatrixValue>;
  const source = tokenSource(token, file);
  const decision = yield* evaluateContextTemplate(token, site, facts, source);
  if (decision.kind === "deferred") return decision;
  return yield* Effect.try({
    try: (): Decision<MatrixValue> => ({ kind: "known", value: plainValue(decision.value) }),
    catch: (error) =>
      error instanceof UnavailableContext
        ? languageError("context-unavailable", source, error.root)
        : languageError("expression-evaluation", source),
  }).pipe(
    Effect.catchIf(
      (error) => error.code === "context-unavailable",
      (error) =>
        deferTemplate(token, site, facts, source, error.context === undefined ? [] : [error.context]),
    ),
  );
});

const map = <A, B>(decision: Decision<A>, f: (value: A) => B | undefined): Decision<B> | undefined => {
  if (decision.kind === "deferred") return decision;
  const value = f(decision.value);
  return value === undefined ? undefined : { kind: "known", value };
};

export const evaluateStrategy = Effect.fnUntraced(function* (
  raw: MappingToken,
  facts: ContextFacts,
  file: string,
): Effect.fn.Return<Decision<Strategy>, PlanningError | LanguageError> {
  const evaluated = yield* evaluateField(raw.find("strategy"), "job.strategy", facts, file);
  const strategy = map(evaluated, (value): Strategy | undefined => {
    if (value === null) return { failFast: true };
    if (!Predicate.isObject(value)) return undefined;
    const failFast = value["fail-fast"] ?? true;
    const maxParallel = value["max-parallel"];
    if (typeof failFast !== "boolean") return undefined;
    if (
      maxParallel !== undefined &&
      (typeof maxParallel !== "number" ||
        !Number.isInteger(maxParallel) ||
        maxParallel < 1 ||
        maxParallel > jobLimits.expansion.maxParallel)
    )
      return undefined;
    return {
      failFast,
      ...(value.matrix === undefined ? {} : { matrix: value.matrix }),
      ...(maxParallel === undefined ? {} : { maxParallel }),
    };
  });
  if (strategy === undefined) return yield* planningError("strategy-invalid", tokenSource(raw, file));
  return strategy;
});

const labels = (value: MatrixValue): readonly string[] | undefined =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value) && value.length > 0 && value.every((label) => typeof label === "string")
      ? value
      : undefined;
// `runs-on` is a label, a label list, or `{ group, labels }` with at least one of them.
const runner = (value: MatrixValue): Runner | undefined => {
  if (!Predicate.isObject(value)) {
    const listed = labels(value);
    return listed === undefined ? undefined : { labels: listed };
  }
  const group = value.group;
  const listed = value.labels === undefined ? [] : labels(value.labels);
  if (listed === undefined || (group !== undefined && typeof group !== "string")) return undefined;
  if (Object.keys(value).some((key) => key !== "group" && key !== "labels")) return undefined;
  if (group === undefined && listed.length === 0) return undefined;
  return { labels: listed, ...(group === undefined ? {} : { group }) };
};

/** Evaluate the per-leg fields with the leg's matrix and strategy facts. */
export const evaluateLegFields = Effect.fnUntraced(function* (
  raw: MappingToken,
  facts: ContextFacts,
  file: string,
): Effect.fn.Return<LegFields, PlanningError | LanguageError> {
  const source = tokenSource(raw, file);
  const timeout = map(
    yield* evaluateField(raw.find("timeout-minutes"), "job.timeout-minutes", facts, file),
    (value) => {
      const minutes = value ?? jobLimits.expansion.timeoutMinutes;
      return typeof minutes === "number" &&
        Number.isFinite(minutes) &&
        minutes > 0 &&
        minutes <= jobLimits.expansion.timeoutMinutes
        ? minutes
        : undefined;
    },
  );
  const continueOnError = map(
    yield* evaluateField(raw.find("continue-on-error"), "job.continue-on-error", facts, file),
    (value) => {
      const flag = value ?? false;
      return typeof flag === "boolean" ? flag : undefined;
    },
  );
  if (timeout === undefined || continueOnError === undefined)
    return yield* planningError("job-field-invalid", source);
  const runsOn = map(yield* evaluateField(raw.find("runs-on"), "job.runs-on", facts, file), runner);
  if (runsOn === undefined) return yield* planningError("runner-invalid", source);
  return { runner: runsOn, timeoutMinutes: timeout, continueOnError };
});

export const jobMapping = (token: TemplateToken, id: string): MappingToken | undefined => {
  const jobs = isMapping(token) ? token.find("jobs") : undefined;
  const job = jobs !== undefined && isMapping(jobs) ? jobs.find(id) : undefined;
  return job !== undefined && isMapping(job) ? job : undefined;
};
