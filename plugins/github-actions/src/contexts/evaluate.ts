import type { Expr } from "@actions/expressions/ast";
import type * as data from "@actions/expressions/data/index";
import type { FunctionDefinition } from "@actions/expressions/funcs/info";
import { isBasicExpression } from "@actions/workflow-parser";
import { TemplateToken } from "@actions/workflow-parser/templates/tokens/template-token";
import { Effect } from "effect";
import {
  type ContextRoot,
  type LanguageError,
  type LanguageSource,
  UnavailableContext,
  isContextRoot,
  languageError,
} from "../language/errors.ts";
import {
  createExpressionBudget,
  evaluateExpression,
  evaluateWith,
  expressionFunctionNames,
  validateExpression,
} from "../language/expressions.ts";
import { evaluateTemplate } from "../language/template.ts";
import { evaluateTruth } from "../language/truth.ts";
import { deferredDepends } from "./depends.ts";
import { type ContextFacts, type ContextSite, createContext, policies } from "./facts.ts";
import { unresolvedReferences } from "./references.ts";
import {
  type StatusSnapshot,
  statusFunctions,
  statusNames,
  statusValues,
  unknownStatusNames,
} from "./status.ts";

export interface Deferred {
  readonly kind: "deferred";
  readonly reason: "context-unavailable";
  /** Every context root it waits on, including `job-status` for undecided status functions. */
  readonly depends: readonly ContextRoot[];
  /** The context paths it may read whose values are unknown. */
  readonly references: readonly string[];
}
export type ContextDecision = { readonly kind: "known"; readonly value: data.ExpressionData } | Deferred;
export type ConditionDecision = { readonly kind: "known"; readonly value: boolean } | Deferred;
const functionsForSite = (
  site: ContextSite,
  snapshot?: StatusSnapshot,
  hashFiles?: FunctionDefinition,
): ReadonlyMap<string, FunctionDefinition> => {
  const functions = new Map<string, FunctionDefinition>();
  if (site === "job.if" || site === "step.if")
    for (const [name, fn] of statusFunctions(site, snapshot)) functions.set(name, fn);
  if (site.startsWith("step."))
    functions.set(
      "hashfiles",
      hashFiles ?? {
        name: "hashFiles",
        minArgs: 1,
        maxArgs: 128,
        call: () => {
          throw new UnavailableContext();
        },
      },
    );
  return functions;
};
const contextFor = (site: ContextSite, facts: ContextFacts, source: LanguageSource) =>
  Effect.try({
    try: () => createContext(site, facts),
    catch: () => languageError("expression-limit", source),
  });
interface DeferInput {
  readonly asts: readonly Expr[];
  readonly site: ContextSite;
  readonly facts: ContextFacts;
  readonly context: data.Dictionary;
  readonly stopped: readonly ContextRoot[];
  readonly snapshot: StatusSnapshot | undefined;
}
const describeDeferred = (input: DeferInput): Deferred => {
  const references = unresolvedReferences(input.asts, input.context);
  // Every unresolved path also names its root, even when evaluation stopped elsewhere first.
  const referenced = references.map((path) => /^[^.[]+/u.exec(path)?.[0].toLowerCase()).filter(isContextRoot);
  return {
    kind: "deferred",
    reason: "context-unavailable",
    depends: deferredDepends({
      asts: input.asts,
      allowed: policies[input.site],
      facts: input.facts,
      unknownStatus:
        input.site === "job.if" || input.site === "step.if"
          ? unknownStatusNames(statusValues(input.site, input.snapshot))
          : [],
      stopped: [...input.stopped, ...referenced],
    }),
    references,
  };
};
// A missing context can stop evaluation before a status call. Inspecting the
// remaining dependencies must still report invalid status facts at the field.
const deferredFrom = (input: DeferInput, source: LanguageSource) =>
  Effect.try({
    try: () => describeDeferred(input),
    catch: () => languageError("expression-limit", source),
  });
export const evaluateContextExpression = (
  text: string,
  site: ContextSite,
  facts: ContextFacts,
  source: LanguageSource,
  snapshot?: StatusSnapshot,
  hashFiles?: FunctionDefinition,
): Effect.Effect<ContextDecision, LanguageError> => {
  const functions = functionsForSite(site, snapshot, hashFiles);
  const options = { contextNames: policies[site], functions };
  return validateExpression(text, source, options).pipe(
    Effect.flatMap((ast) =>
      contextFor(site, facts, source).pipe(
        Effect.flatMap((context) =>
          evaluateExpression(text, context, source, options).pipe(
            Effect.map((value): ContextDecision => ({ kind: "known", value })),
            Effect.catchIf(
              (error) => error.code === "context-unavailable",
              (error) =>
                deferredFrom(
                  {
                    asts: [ast],
                    site,
                    facts,
                    context,
                    snapshot,
                    stopped: error.context === undefined ? [] : [error.context],
                  },
                  source,
                ),
            ),
          ),
        ),
      ),
    ),
  );
};
/** The truthiness of `text`, deciding `&&`, `||`, and `!` from whichever operands are known. */
export const evaluateContextTruth = (
  text: string,
  site: "job.if" | "step.if",
  facts: ContextFacts,
  source: LanguageSource,
  snapshot?: StatusSnapshot,
  hashFiles?: FunctionDefinition,
): Effect.Effect<ConditionDecision, LanguageError> => {
  const options = { contextNames: policies[site], functions: functionsForSite(site, snapshot, hashFiles) };
  return contextFor(site, facts, source).pipe(
    Effect.flatMap((context) =>
      evaluateWith(text, context, source, options, createExpressionBudget(), (ast, evaluate) => ({
        ast,
        truth: evaluateTruth(ast, evaluate),
      })).pipe(
        Effect.flatMap(({ ast, truth }) =>
          truth.value === undefined
            ? deferredFrom({ asts: [ast], site, facts, context, snapshot, stopped: truth.stopped }, source)
            : Effect.succeed<ConditionDecision>({ kind: "known", value: truth.value }),
        ),
      ),
    ),
  );
};
/** Whether a condition calls a status function; one without gets GitHub's implicit `success() &&`. */
const conditionUsesStatus = (
  text: string,
  site: "job.if" | "step.if",
  source: LanguageSource,
): Effect.Effect<boolean, LanguageError> =>
  validateExpression(text, source, { contextNames: policies[site], functions: functionsForSite(site) }).pipe(
    Effect.map((ast) =>
      expressionFunctionNames(ast).some((name) =>
        (statusNames as readonly string[]).includes(name.toLowerCase()),
      ),
    ),
  );
export const evaluateCondition = (
  text: string,
  site: "job.if" | "step.if",
  facts: ContextFacts,
  snapshot: StatusSnapshot | undefined,
  source: LanguageSource,
  hashFiles?: FunctionDefinition,
): Effect.Effect<ConditionDecision, LanguageError> =>
  conditionUsesStatus(text, site, source).pipe(
    Effect.flatMap((hasStatus) =>
      evaluateContextTruth(
        hasStatus ? text : `success() && (${text})`,
        site,
        facts,
        source,
        snapshot,
        hashFiles,
      ),
    ),
  );

const templateExpressions = (token: TemplateToken): readonly string[] =>
  Array.from(TemplateToken.traverse(token)).flatMap(([, item]) =>
    isBasicExpression(item) ? [item.expression] : [],
  );
/** Defer a template field: every context root and path its expressions may read. */
export const deferTemplate = (
  token: TemplateToken,
  site: ContextSite,
  facts: ContextFacts,
  source: LanguageSource,
  stopped: readonly ContextRoot[],
  snapshot?: StatusSnapshot,
): Effect.Effect<Deferred, LanguageError> => {
  const options = { contextNames: policies[site], source, functions: functionsForSite(site, snapshot) };
  return Effect.all([
    Effect.forEach(templateExpressions(token), (text) => validateExpression(text, source, options)),
    contextFor(site, facts, source),
  ]).pipe(
    Effect.flatMap(([asts, context]) =>
      deferredFrom({ asts, site, facts, context, snapshot, stopped }, source),
    ),
  );
};
export const evaluateContextTemplate = (
  token: TemplateToken,
  site: ContextSite,
  facts: ContextFacts,
  source: LanguageSource,
  snapshot?: StatusSnapshot,
  hashFiles?: FunctionDefinition,
): Effect.Effect<ContextDecision, LanguageError> => {
  const options = {
    contextNames: policies[site],
    source,
    functions: functionsForSite(site, snapshot, hashFiles),
  };
  return contextFor(site, facts, source).pipe(
    Effect.flatMap((context) => evaluateTemplate(token, context, options)),
    Effect.map((value): ContextDecision => ({ kind: "known", value })),
    Effect.catchIf(
      (error) => error.code === "context-unavailable",
      (error) =>
        deferTemplate(
          token,
          site,
          facts,
          source,
          error.context === undefined ? [] : [error.context],
          snapshot,
        ),
    ),
  );
};
