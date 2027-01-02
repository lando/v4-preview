import { isString } from "@actions/workflow-parser";
import type { WorkflowJob } from "@actions/workflow-parser/model/workflow-template";
import type { MappingToken } from "@actions/workflow-parser/templates/tokens/index";
import { Effect } from "effect";
import {
  type ContextFacts,
  type Deferred,
  type Status,
  type StatusSnapshot,
  evaluateCondition,
  evaluateContextTruth,
} from "../contexts/index.ts";
import type { LanguageError, LanguageSource } from "../language/errors.ts";
import { tokenSource } from "../language/template.ts";
import { type PlanningError, planningError } from "./errors.ts";
import {
  type Decision,
  type LegFields,
  evaluateField,
  evaluateLegFields,
  evaluateStrategy,
} from "./job-fields.ts";
import { type MatrixLeg, type MatrixValue, expandMatrixWithBudget } from "./matrix.ts";

// One reading of a job for static intent and the scheduler: its condition under whatever
// dependency facts are known, then its strategy, matrix legs, and per-leg fields.
export type Unresolved = Pick<Deferred, "depends" | "references">;
/** A job whose known end decided a dependent's condition. */
export interface DependencyCause {
  readonly job: string;
  readonly result: Exclude<Status, "success">;
}
export type ConditionIntent =
  | { readonly status: "always" | "when-needs-succeed"; readonly assumed?: true }
  | {
      readonly status: "never";
      readonly assumed?: true;
      /** Set when known dependency results, not the job's own expression alone, decided it. */
      readonly because?: readonly DependencyCause[];
    }
  | ({ readonly status: "runtime" } & Unresolved);
export interface LegIntent extends LegFields {
  readonly matrix: MatrixLeg;
  readonly name: Decision<string>;
  readonly assumed?: true;
}
export type StrategyIntent =
  | {
      readonly status: "known";
      readonly failFast: boolean;
      readonly maxParallel?: number;
      readonly legs: readonly LegIntent[];
      readonly assumed?: true;
    }
  | ({ readonly status: "runtime" } & Unresolved)
  | { readonly status: "not-applicable" | "not-expanded" };

const unresolved = ({ depends, references }: Deferred): Unresolved => ({ depends, references });

export interface ConditionInput {
  /** The parser's condition text, with GitHub's implicit `success() &&` already applied. */
  readonly text: string;
  readonly hasNeeds: boolean;
  readonly facts: ContextFacts;
  readonly snapshot: StatusSnapshot;
  readonly source: LanguageSource;
}
// `success()` alone, or the parser's `success() && (<authored>)` wrapper.
const defaultGate = (text: string): { readonly authored?: string } | undefined => {
  if (text.replace(/\s/gu, "").toLowerCase() === "success()") return {};
  const authored = /^success\(\) && \((.*)\)$/su.exec(text)?.[1];
  return authored === undefined ? undefined : { authored };
};

/**
 * A known condition is `always` or `never`. A default-gated one whose own part holds,
 * while `success()` still waits on unknown dependency results, is `when-needs-succeed`;
 * nothing assumes how a needed job ends.
 */
export const classifyCondition = Effect.fnUntraced(function* (
  input: ConditionInput,
): Effect.fn.Return<ConditionIntent, LanguageError> {
  const { text, facts, snapshot, source } = input;
  const decision = yield* evaluateCondition(text, "job.if", facts, snapshot, source);
  if (decision.kind === "known") return { status: decision.value ? "always" : "never" };
  const gate = input.hasNeeds ? defaultGate(text) : undefined;
  if (gate === undefined) return { status: "runtime", ...unresolved(decision) };
  if (gate.authored === undefined) return { status: "when-needs-succeed" };
  const authored = yield* evaluateContextTruth(gate.authored, "job.if", facts, source, snapshot).pipe(
    Effect.catchIf(
      (error) => error.code === "expression-syntax",
      () => Effect.succeed(undefined),
    ),
  );
  return authored?.kind === "known" && authored.value
    ? { status: "when-needs-succeed" }
    : { status: "runtime", ...unresolved(decision) };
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

export interface ExpansionInput {
  readonly job: WorkflowJob;
  readonly raw: MappingToken;
  readonly facts: ContextFacts;
  /** Matrix combinations the workflow may still expand, counted before exclusions. */
  readonly remaining: number;
  readonly file: string;
}
export interface Expansion {
  readonly strategy: StrategyIntent;
  /** The pre-exclusion product this expansion charged against the workflow budget. */
  readonly budgetUsed: number;
}

/** Evaluate the strategy, expand the matrix within the budget, and evaluate each leg. */
export const expandJob = Effect.fnUntraced(function* (
  input: ExpansionInput,
): Effect.fn.Return<Expansion, PlanningError | LanguageError> {
  const { job, raw, facts, file } = input;
  if (job.type === "reusableWorkflowJob") return { strategy: { status: "not-expanded" }, budgetUsed: 0 };
  const strategy = yield* evaluateStrategy(raw, facts, file);
  if (strategy.kind === "deferred")
    return { strategy: { status: "runtime", ...unresolved(strategy) }, budgetUsed: 0 };
  const source = tokenSource(raw.find("strategy") ?? raw, file);
  if (input.remaining < 1) return yield* planningError("workflow-matrix-limit", source);
  const expansion =
    strategy.value.matrix === undefined
      ? { legs: [{}], budgetUsed: 1 }
      : yield* expandMatrixWithBudget(strategy.value.matrix, { maxJobs: input.remaining, source });
  const matrices = expansion.legs;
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
    strategy: {
      status: "known",
      failFast: strategy.value.failFast,
      ...(strategy.value.maxParallel === undefined ? {} : { maxParallel: strategy.value.maxParallel }),
      legs,
    },
    budgetUsed: expansion.budgetUsed,
  };
});
