import { truthy } from "@actions/expressions/result";
import { isString } from "@actions/workflow-parser";
import type { WorkflowJob } from "@actions/workflow-parser/model/workflow-template";
import type { MappingToken } from "@actions/workflow-parser/templates/tokens/index";
import { Effect } from "effect";
import {
  type ContextFacts,
  type Deferred,
  evaluateCondition,
  evaluateContextExpression,
} from "../contexts/index.ts";
import type { ContextRoot, LanguageError, LanguageSource } from "../language/errors.ts";
import type { ParsedWorkflowLanguage } from "../language/parse.ts";
import { tokenSource } from "../language/template.ts";
import { type PlanningError, planningError } from "./errors.ts";
import { validateJobGraph } from "./graph.ts";
import {
  type Decision,
  type LegFields,
  evaluateField,
  evaluateLegFields,
  evaluateStrategy,
  jobMapping,
} from "./job-fields.ts";
import { type MatrixLeg, type MatrixValue, expandMatrixWithBudget } from "./matrix.ts";

// Private, unredacted static intent. Only the report projection may turn it into output.
export type ConditionIntent =
  | { readonly status: "always" | "never" | "when-needs-succeed" }
  | { readonly status: "runtime"; readonly depends: readonly ContextRoot[] };
export interface LegIntent extends LegFields {
  readonly matrix: MatrixLeg;
  readonly name: Decision<string>;
}
export type StrategyIntent =
  | {
      readonly status: "known";
      readonly failFast: boolean;
      readonly maxParallel?: number;
      readonly legs: readonly LegIntent[];
    }
  | { readonly status: "runtime"; readonly depends: readonly ContextRoot[] }
  | { readonly status: "not-applicable" | "not-expanded" };
export interface JobIntent {
  readonly job: WorkflowJob;
  readonly condition: ConditionIntent;
  readonly conditionSource?: LanguageSource;
  readonly strategy: StrategyIntent;
}

const runtime = (deferred: Deferred, extra: readonly ContextRoot[] = []): ConditionIntent => ({
  status: "runtime",
  depends: [...new Set([...deferred.depends, ...extra])],
});
const fresh = { cancelled: false, previousSteps: [], ancestorJobs: [] } as const;

// Only provable default gating becomes `when-needs-succeed`; nothing assumes how needed jobs end.
const classifyCondition = Effect.fnUntraced(function* (
  job: WorkflowJob,
  facts: ContextFacts,
  source: LanguageSource,
): Effect.fn.Return<ConditionIntent, LanguageError> {
  const text = job.if.expression;
  const hasNeeds = (job.needs ?? []).length > 0;
  if (!hasNeeds) {
    const decision = yield* evaluateCondition(text, "job.if", facts, fresh, source);
    return decision.kind === "deferred" ? runtime(decision) : { status: decision.value ? "always" : "never" };
  }
  if (text.replace(/\s/gu, "").toLowerCase() === "success()") return { status: "when-needs-succeed" };
  // The parser writes a condition without a status call as `success() && (<authored>)`;
  // the authored part alone then decides between never and default gating.
  const authoredText = /^success\(\) && \((.*)\)$/su.exec(text)?.[1];
  const authored =
    authoredText === undefined
      ? undefined
      : yield* evaluateContextExpression(authoredText, "job.if", facts, source).pipe(
          Effect.catchIf(
            (error) => error.code === "expression-syntax",
            () => Effect.succeed(undefined),
          ),
        );
  if (authored === undefined) {
    const decision = yield* evaluateCondition(text, "job.if", facts, undefined, source);
    return decision.kind === "deferred" ? runtime(decision) : { status: decision.value ? "always" : "never" };
  }
  if (authored.kind === "deferred") return runtime(authored, ["job-status"]);
  return { status: truthy(authored.value) ? "when-needs-succeed" : "never" };
});

const display = (value: MatrixValue): string =>
  value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
// GitHub appends the leg's matrix values to a literal or default job name.
const legName = Effect.fnUntraced(function* (
  job: WorkflowJob,
  raw: MappingToken,
  facts: ContextFacts,
  matrix: MatrixLeg,
  file: string,
): Effect.fn.Return<Decision<string>, LanguageError> {
  const token = raw.find("name");
  const suffix =
    Object.keys(matrix).length === 0 ? "" : ` (${Object.values(matrix).map(display).join(", ")})`;
  if (token === undefined) return { kind: "known", value: `${job.id.value}${suffix}` };
  if (isString(token)) return { kind: "known", value: `${token.value}${suffix}` };
  const evaluated = yield* evaluateField(token, "job.name", facts, file);
  return evaluated.kind === "deferred" ? evaluated : { kind: "known", value: display(evaluated.value) };
});

const expand = Effect.fnUntraced(function* (
  job: WorkflowJob,
  raw: MappingToken,
  facts: ContextFacts,
  budget: { remaining: number },
  file: string,
): Effect.fn.Return<StrategyIntent, PlanningError | LanguageError> {
  const strategy = yield* evaluateStrategy(raw, facts, file);
  if (strategy.kind === "deferred") return { status: "runtime", depends: strategy.depends };
  const source = tokenSource(raw.find("strategy") ?? raw, file);
  if (budget.remaining < 1) return yield* planningError("workflow-matrix-limit", source);
  const expansion =
    strategy.value.matrix === undefined
      ? { legs: [{}], budgetUsed: 1 }
      : yield* expandMatrixWithBudget(strategy.value.matrix, { maxJobs: budget.remaining, source });
  const matrices = expansion.legs;
  budget.remaining -= expansion.budgetUsed;
  const legs: LegIntent[] = [];
  for (const [index, matrix] of matrices.entries()) {
    const legFacts: ContextFacts = {
      ...facts,
      matrix,
      strategy: {
        "job-index": index,
        "job-total": matrices.length,
        "max-parallel": strategy.value.maxParallel ?? matrices.length,
        "fail-fast": strategy.value.failFast,
      },
    };
    const fields = yield* evaluateLegFields(raw, legFacts, file);
    legs.push({ ...fields, matrix, name: yield* legName(job, raw, legFacts, matrix, file) });
  }
  return {
    status: "known",
    failFast: strategy.value.failFast,
    ...(strategy.value.maxParallel === undefined ? {} : { maxParallel: strategy.value.maxParallel }),
    legs,
  };
});

/** Static per-job analysis in `needs` order: conditions first, then strategy and leg fields. */
export const analyzeWorkflow = Effect.fn("ActionsPlanning.analyzeWorkflow")(function* (
  parsed: ParsedWorkflowLanguage,
  facts: ContextFacts,
) {
  const file = parsed.source.file;
  const jobs = parsed.workflow.jobs;
  const order = yield* validateJobGraph(
    jobs.map((job) => {
      const raw = jobMapping(parsed.token, job.id.value);
      return {
        id: job.id.value,
        needs: (job.needs ?? []).map((need) => need.value),
        source: tokenSource(raw?.find("needs") ?? job.id, file),
      };
    }),
    parsed.source,
  );
  const budget = { remaining: 256 };
  const intents: JobIntent[] = [];
  for (const id of order) {
    const job = jobs.find((candidate) => candidate.id.value === id);
    const raw = jobMapping(parsed.token, id);
    if (job === undefined || raw === undefined) return yield* planningError("job-invalid", parsed.source);
    const ifToken = raw.find("if");
    const conditionSource = tokenSource(ifToken ?? job.id, file);
    const condition = yield* classifyCondition(job, facts, conditionSource);
    const strategy: StrategyIntent =
      condition.status === "never"
        ? { status: "not-applicable" }
        : job.type === "reusableWorkflowJob"
          ? { status: "not-expanded" }
          : yield* expand(job, raw, facts, budget, file);
    intents.push({ job, condition, strategy, ...(ifToken === undefined ? {} : { conditionSource }) });
  }
  return intents;
});
