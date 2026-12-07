import type { WorkflowJob } from "@actions/workflow-parser/model/workflow-template";
import { Effect } from "effect";
import type { ContextFacts, NeedFacts, Status } from "../contexts/index.ts";
import type { LanguageSource } from "../language/errors.ts";
import type { ParsedWorkflowLanguage } from "../language/parse.ts";
import { tokenSource } from "../language/template.ts";
import { planningError } from "./errors.ts";
import { validateJobGraph } from "./graph.ts";
import {
  type ConditionInput,
  type ConditionIntent,
  type DependencyCause,
  type StrategyIntent,
  classifyCondition,
  expandJob,
} from "./job-evaluation.ts";
import { jobMapping } from "./job-fields.ts";

export type { ConditionIntent, LegIntent, StrategyIntent } from "./job-evaluation.ts";
// Private, unredacted static intent. Only the report projection may turn it into output.
export interface JobIntent {
  readonly job: WorkflowJob;
  readonly condition: ConditionIntent;
  readonly conditionSource?: LanguageSource;
  readonly strategy: StrategyIntent;
}
/** Explicit what-if facts about how jobs end, keyed by job ID. */
export type JobAssumptions = ReadonlyMap<string, NeedFacts>;

// A job whose condition is false is skipped, with no outputs: a fact its dependents see.
const skipped: NeedFacts = { result: "skipped", outputs: { values: {}, complete: true } };

const ancestorStatus = ({ result }: { readonly result: Status | undefined }) =>
  result === undefined ? {} : { result };
const isCause = (entry: {
  readonly job: string;
  readonly result: Status | undefined;
}): entry is DependencyCause => entry.result !== undefined && entry.result !== "success";
/**
 * Whether known dependency results, rather than the job's own expression alone, made a
 * condition false: the same condition with every dependency result unknown is not false.
 * The cause names the direct needs that did not succeed, else the ancestors that did not.
 */
const dependencyCause = Effect.fnUntraced(function* (
  input: ConditionInput,
  direct: readonly { readonly job: string; readonly result: Status | undefined }[],
  lineage: readonly { readonly job: string; readonly result: Status | undefined }[],
) {
  const causes = direct.filter(isCause);
  const because = causes.length > 0 ? causes : lineage.filter(isCause);
  if (because.length === 0) return {};
  const unknown = yield* classifyCondition({
    ...input,
    facts: { ...input.facts, needs: Object.fromEntries(direct.map(({ job }) => [job, {}])) },
    snapshot: { ...input.snapshot, ancestorJobs: lineage.map(() => ({})) },
  });
  return unknown.status === "never" ? {} : { because };
});

/**
 * Static per-job analysis in `needs` order: the condition under what is known about the
 * dependencies (determined skips and assumptions only, never an invented success), then
 * strategy and leg fields. The plan models a run that nobody cancels.
 */
export const analyzeWorkflow = Effect.fn("ActionsPlanning.analyzeWorkflow")(function* (
  parsed: ParsedWorkflowLanguage,
  facts: ContextFacts,
  assumptions: JobAssumptions = new Map(),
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
  let remaining = 256;
  const known = new Map<string, NeedFacts>();
  const lineages = new Map<string, ReadonlySet<string>>();
  const intents: JobIntent[] = [];
  for (const id of order) {
    const job = jobs.find((candidate) => candidate.id.value === id);
    const raw = jobMapping(parsed.token, id);
    if (job === undefined || raw === undefined) return yield* planningError("job-invalid", parsed.source);
    const needs = (job.needs ?? []).map((need) => need.value);
    const lineage = new Set(needs.flatMap((need) => [need, ...(lineages.get(need) ?? [])]));
    lineages.set(id, lineage);
    const jobFacts: ContextFacts = {
      ...facts,
      needs: Object.fromEntries(needs.map((need) => [need, known.get(need) ?? {}])),
    };
    const ifToken = raw.find("if");
    const conditionSource = tokenSource(ifToken ?? job.id, file);
    const results = (ids: Iterable<string>) =>
      [...ids].map((ancestor) => ({ job: ancestor, result: known.get(ancestor)?.result }));
    const input: ConditionInput = {
      text: job.if.expression,
      hasNeeds: needs.length > 0,
      facts: jobFacts,
      snapshot: { cancelled: false, previousSteps: [], ancestorJobs: results(lineage).map(ancestorStatus) },
      source: conditionSource,
    };
    const decided = yield* classifyCondition(input);
    const condition =
      decided.status === "never"
        ? { ...decided, ...(yield* dependencyCause(input, results(needs), results(lineage))) }
        : decided;
    known.set(id, condition.status === "never" ? skipped : (assumptions.get(id) ?? {}));
    let strategy: StrategyIntent = { status: "not-applicable" };
    if (condition.status !== "never") {
      const expansion = yield* expandJob({ job, raw, facts: jobFacts, remaining, file });
      remaining -= expansion.budgetUsed;
      strategy = expansion.strategy;
    }
    intents.push({ job, condition, strategy, ...(ifToken === undefined ? {} : { conditionSource }) });
  }
  return intents;
});
