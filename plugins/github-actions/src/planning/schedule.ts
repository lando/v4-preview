import { isMapping } from "@actions/workflow-parser";
import type { MappingToken } from "@actions/workflow-parser/templates/tokens/index";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect } from "effect";
import {
  type VerifiedActionSource,
  loadActionMetadata,
  parseActionReference,
} from "../actions/source/index.ts";
import type { ContextFacts, NeedFacts, Status, StatusSnapshot } from "../contexts/index.ts";
import { languageError } from "../language/errors.ts";
import { expressionDataFromUnknownSync } from "../language/expressions.ts";
import type { ParsedWorkflowLanguage } from "../language/parse.ts";
import { tokenSource } from "../language/template.ts";
import { type PlanningError, planningError } from "./errors.ts";
import { validateJobGraph } from "./graph.ts";
import { classifyCondition, expandJob } from "./job-evaluation.ts";
import { jobMapping } from "./job-fields.ts";
import type { MatrixLeg } from "./matrix.ts";
import { detectFeatures } from "./registry.ts";

export interface ScheduleOptions {
  readonly facts?: ContextFacts;
  readonly maxJobs?: number;
  readonly maxParallel?: number;
  readonly actionSources?: readonly VerifiedActionSource[];
}
export type LegState = "queued" | "waiting" | "ready" | "running" | "completed" | "cancel-requested";
export interface ScheduledLeg {
  readonly id: string;
  readonly jobId: string;
  readonly matrix: MatrixLeg;
  readonly state: LegState;
  readonly continueOnError: boolean;
  readonly timeoutMs: number;
  readonly maxParallel: number;
  readonly failFast: boolean;
  readonly outcome?: Status;
  readonly conclusion?: Status;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly active: boolean;
  readonly completionOrder?: number;
  readonly cancellation?: "workflow" | "fail-fast" | "timeout";
}
export interface ScheduledJob {
  readonly id: string;
  readonly needs: readonly string[];
  readonly state: "deferred" | "skipped" | "expanded";
  readonly reason?: "context-unavailable";
  readonly outputResolution: "absent" | "external-job-facts-required";
  readonly outputNames: readonly string[];
  readonly expansionBudget: number;
}
export interface ExternalCompletion {
  readonly legId: string;
  readonly outcome: Status;
  readonly outputs?: Readonly<Record<string, string>>;
}
export interface AdvanceFacts {
  readonly resolvedOutputs?: readonly {
    readonly legId: string;
    readonly outputs: Readonly<Record<string, string>>;
  }[];
  readonly completions?: readonly ExternalCompletion[];
  readonly started?: readonly string[];
  readonly cancelled?: boolean;
  readonly elapsedMs?: Readonly<Record<string, number>>;
}
export interface ScheduledAction {
  readonly jobId: string;
  readonly stepIndex: number;
  readonly kind: "script" | "metadata-deferred" | "node20" | "node24" | "docker";
  readonly lifecycle: "external-facts-required";
}
const freezeData = <A>(value: A): A => {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
  return value;
};
interface PrivateState {
  readonly conditions: Readonly<Record<string, string>>;
  readonly actions: readonly ScheduledAction[];
  readonly parsed: ParsedWorkflowLanguage;
  readonly options: ScheduleOptions;
  readonly cancelled: boolean;
}
const internals = new WeakMap<WorkflowSchedule, PrivateState>();
/** Private semantic state. Its authored data cannot accidentally become JSON or inspection output. */
export class WorkflowSchedule {
  constructor(
    readonly jobs: readonly ScheduledJob[],
    readonly legs: readonly ScheduledLeg[],
    state: PrivateState,
  ) {
    freezeData(jobs);
    freezeData(legs);
    freezeData(state.actions);
    internals.set(this, state);
    this.actions = state.actions;
    Object.freeze(this);
  }
  readonly actions: readonly ScheduledAction[];
  readonly assessment = "execution-unassessed" as const;
  toJSON() {
    return "<private Actions schedule state>";
  }
  toString() {
    return this.toJSON();
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toJSON();
  }
}
const rawJob = (parsed: ParsedWorkflowLanguage, id: string): MappingToken | undefined =>
  jobMapping(parsed.token, id);
const aggregate = (legs: readonly ScheduledLeg[]): Status | undefined => {
  if (legs.some((leg) => leg.conclusion === undefined)) return undefined;
  if (legs.some((leg) => leg.conclusion === "failure")) return "failure";
  if (legs.some((leg) => leg.conclusion === "cancelled")) return "cancelled";
  return legs.length > 0 && legs.every((leg) => leg.conclusion === "skipped") ? "skipped" : "success";
};
const resultOf = (
  id: string,
  jobs: readonly ScheduledJob[],
  legs: readonly ScheduledLeg[],
): Status | undefined => {
  const job = jobs.find((candidate) => candidate.id === id);
  if (job?.state === "skipped") return "skipped";
  return job?.state === "expanded" ? aggregate(legs.filter((leg) => leg.jobId === id)) : undefined;
};
// Direct needs and every ancestor's result, each unknown until its legs conclude.
const dependencyFacts = (
  job: ScheduledJob,
  jobs: readonly ScheduledJob[],
  legs: readonly ScheduledLeg[],
  cancelled: boolean,
  facts: ContextFacts,
): { facts: ContextFacts; snapshot: StatusSnapshot; complete: boolean } => {
  const needs: Record<string, NeedFacts> = Object.create(null);
  for (const id of job.needs) {
    const needed = jobs.find((candidate) => candidate.id === id);
    const neededLegs = legs.filter((leg) => leg.jobId === id);
    const result = resultOf(id, jobs, legs);
    const ordered = [...neededLegs].sort(
      (left, right) => (left.completionOrder ?? 0) - (right.completionOrder ?? 0),
    );
    // A leg without resolved outputs could overwrite any name, so none is known until all are.
    const outputsKnown =
      result !== undefined &&
      (needed?.outputResolution !== "external-job-facts-required" ||
        neededLegs.every((leg) => leg.outputs !== undefined));
    needs[id] = {
      ...(result === undefined ? {} : { result }),
      ...(outputsKnown
        ? {
            outputs: {
              values: Object.fromEntries(ordered.flatMap((leg) => Object.entries(leg.outputs ?? {}))),
              complete: true,
            },
          }
        : {}),
    };
  }
  const { needs: _needs, matrix: _matrix, strategy: _strategy, ...baseFacts } = facts;
  const ancestorIds = new Set<string>();
  const collect = (id: string): void => {
    if (ancestorIds.has(id)) return;
    ancestorIds.add(id);
    for (const need of jobs.find((candidate) => candidate.id === id)?.needs ?? []) collect(need);
  };
  for (const id of job.needs) collect(id);
  const ancestorJobs = [...ancestorIds].map((id) => {
    const result = resultOf(id, jobs, legs);
    return result === undefined ? {} : { result };
  });
  const complete = job.needs.every((id) => needs[id]?.result !== undefined);
  return {
    facts: { ...baseFacts, needs },
    complete,
    // GitHub evaluates a job when its needs finish, so a run that is not cancelled yet
    // may still be by then; only a cancellation, which cannot be undone, is known early.
    snapshot: {
      ...(cancelled || complete ? { cancelled } : {}),
      previousSteps: [],
      ancestorJobs,
    },
  };
};
const admitLimits = (options: ScheduleOptions): Effect.Effect<void, PlanningError> => {
  const jobs = options.maxJobs ?? 256;
  const parallel = options.maxParallel ?? 4;
  return Number.isInteger(jobs) &&
    jobs > 0 &&
    jobs <= 256 &&
    Number.isInteger(parallel) &&
    parallel > 0 &&
    parallel <= 4
    ? Effect.void
    : Effect.fail(planningError("plan-limit"));
};
const expandPending = Effect.fn("ActionsPlanning.expandPending")(function* (
  state: PrivateState,
  inputJobs: readonly ScheduledJob[],
  inputLegs: readonly ScheduledLeg[],
) {
  const jobs = [...inputJobs];
  const legs = [...inputLegs];
  for (let index = 0; index < jobs.length; index++) {
    const job = jobs[index];
    if (job === undefined) return yield* Effect.fail(planningError("job-invalid", state.parsed.source));
    if (job.state !== "deferred") continue;
    const raw = rawJob(state.parsed, job.id);
    const parsedJob = state.parsed.workflow.jobs.find((candidate) => candidate.id.value === job.id);
    if (raw === undefined || parsedJob === undefined)
      return yield* Effect.fail(planningError("job-invalid", state.parsed.source));
    const file = state.parsed.source.file;
    const dependency = dependencyFacts(job, jobs, legs, state.cancelled, state.options.facts ?? {});
    const condition = yield* classifyCondition({
      text: state.conditions[job.id] ?? "success()",
      hasNeeds: job.needs.length > 0,
      facts: dependency.facts,
      snapshot: dependency.snapshot,
      source: tokenSource(raw.find("if") ?? raw, file),
    });
    if (condition.status === "never") {
      jobs[index] = { ...job, state: "skipped" };
      continue;
    }
    if (condition.status !== "always") continue;
    const maxJobs = state.options.maxJobs ?? 256;
    const expansion = yield* expandJob({
      job: parsedJob,
      raw,
      facts: dependency.facts,
      remaining: maxJobs - jobs.reduce((total, job) => total + job.expansionBudget, 0),
      file,
    });
    const strategy = expansion.strategy;
    if (strategy.status !== "known") continue;
    if (strategy.legs.length === 0) {
      jobs[index] = { ...job, state: "skipped", expansionBudget: expansion.budgetUsed };
      continue;
    }
    const cap = state.options.maxParallel ?? 4;
    const next: ScheduledLeg[] = [];
    for (const [matrixIndex, leg] of strategy.legs.entries()) {
      const { continueOnError, timeoutMinutes, runner } = leg;
      if (
        continueOnError.kind === "deferred" ||
        timeoutMinutes.kind === "deferred" ||
        runner.kind === "deferred"
      )
        break;
      next.push({
        id: `job-${index}-leg-${matrixIndex}`,
        jobId: job.id,
        matrix: leg.matrix,
        state: "waiting",
        active: false,
        continueOnError: continueOnError.value,
        timeoutMs: timeoutMinutes.value * 60000,
        maxParallel: Math.min(strategy.maxParallel ?? cap, cap),
        failFast: strategy.failFast,
      });
    }
    if (next.length !== strategy.legs.length) continue;
    jobs[index] = { ...job, state: "expanded", expansionBudget: expansion.budgetUsed };
    legs.push(...next);
  }
  const globalLimit = state.options.maxParallel ?? 4;
  let occupied = legs.filter((leg) => leg.active).length;
  const perJob = new Map<string, number>();
  for (const leg of legs) if (leg.active) perJob.set(leg.jobId, (perJob.get(leg.jobId) ?? 0) + 1);
  for (let index = 0; index < legs.length; index++) {
    const leg = legs[index];
    if (leg === undefined) return yield* Effect.fail(planningError("plan-invalid", state.parsed.source));
    if (leg.state === "completed" || leg.state === "cancel-requested") continue;
    const owner = jobs.find((job) => job.id === leg.jobId);
    if (owner === undefined) return yield* Effect.fail(planningError("plan-invalid", state.parsed.source));
    const dependency = dependencyFacts(owner, jobs, legs, state.cancelled, state.options.facts ?? {});
    const failed = legs.some((other) => other.jobId === leg.jobId && other.conclusion === "failure");
    if (leg.failFast && failed) {
      legs[index] = { ...leg, state: "cancel-requested", cancellation: "fail-fast" };
      continue;
    }
    if (state.cancelled) {
      // GitHub re-evaluates a running job's condition on cancellation, and evaluates a job
      // none of whose legs has started like any other: `cancelled()` and `always()` hold.
      const started = legs.some(
        (other) =>
          other.jobId === leg.jobId &&
          (other.active || other.state === "completed" || other.state === "cancel-requested"),
      );
      const raw = rawJob(state.parsed, owner.id);
      const source = tokenSource(raw?.find("if") ?? raw ?? state.parsed.token, state.parsed.source.file);
      const condition =
        leg.state === "running" || !started
          ? yield* classifyCondition({
              text: state.conditions[owner.id] ?? "success()",
              hasNeeds: owner.needs.length > 0,
              facts: dependency.facts,
              snapshot: dependency.snapshot,
              source,
            })
          : undefined;
      if (leg.state === "running") {
        if (condition?.status !== "always" && condition?.status !== "never")
          return yield* Effect.fail(languageError("context-unavailable", source));
        if (condition.status === "always") continue;
      }
      if (condition?.status !== "always") {
        legs[index] = { ...leg, state: "cancel-requested", cancellation: "workflow" };
        continue;
      }
    }
    if (leg.state === "running") continue;
    if (!dependency.complete) {
      legs[index] = { ...leg, state: "waiting" };
      continue;
    }
    if (occupied < globalLimit && (perJob.get(leg.jobId) ?? 0) < leg.maxParallel) {
      legs[index] = { ...leg, state: "ready" };
      occupied++;
      perJob.set(leg.jobId, (perJob.get(leg.jobId) ?? 0) + 1);
    } else legs[index] = { ...leg, state: "queued" };
  }
  return new WorkflowSchedule(jobs, legs, state);
});
const assessActions = Effect.fn("ActionsPlanning.assessActions")(function* (
  parsed: ParsedWorkflowLanguage,
  sources: readonly VerifiedActionSource[],
) {
  if (sources.length > 64) return yield* Effect.fail(planningError("action-metadata-limit", parsed.source));
  const metadata = [];
  for (const source of sources) metadata.push(yield* loadActionMetadata(source));
  const used = new Set<(typeof metadata)[number]>();
  const actions: ScheduledAction[] = [];
  const expanding = new Set<string>();
  for (const job of parsed.workflow.jobs) {
    if (job.type !== "job") continue;
    if (job.steps.length > 256 || actions.length + job.steps.length > 1024)
      return yield* Effect.fail(planningError("step-limit", parsed.source));
    for (let stepIndex = 0; stepIndex < job.steps.length; stepIndex++) {
      const step = job.steps[stepIndex];
      if (step === undefined) return yield* Effect.fail(planningError("job-invalid", parsed.source));
      if ("run" in step) {
        actions.push({
          jobId: job.id.value,
          stepIndex,
          kind: "script",
          lifecycle: "external-facts-required",
        });
        continue;
      }
      // Other step kinds are refused through the feature registry.
      if (!("uses" in step)) continue;
      const reference = yield* parseActionReference(
        step.uses.value,
        tokenSource(step.uses, parsed.source.file),
      );
      const resolved =
        reference.kind === "repository"
          ? metadata.find(
              (item) =>
                item.receipt.origin === reference.origin &&
                item.receipt.repository === reference.repository &&
                item.receipt.subpath === reference.subpath &&
                item.receipt.requestedRef === reference.requestedRef &&
                (reference.commit === undefined || item.receipt.commit === reference.commit),
            )
          : undefined;
      if (resolved !== undefined) used.add(resolved);
      if (resolved?.kind === "composite" || resolved?.kind === "reusable-workflow") {
        expanding.add(`${job.id.value}:${stepIndex}`);
        continue;
      }
      actions.push({
        jobId: job.id.value,
        stepIndex,
        kind: resolved?.kind ?? "metadata-deferred",
        lifecycle: "external-facts-required",
      });
    }
  }
  if (used.size !== metadata.length)
    return yield* Effect.fail(planningError("action-metadata-mismatch", parsed.source));
  return { actions, expanding };
});
export const scheduleWorkflow = Effect.fn("ActionsPlanning.scheduleWorkflow")(function* (
  input: ParsedWorkflowLanguage,
  initialOptions: ScheduleOptions = {},
) {
  let parsed = input;
  let options = initialOptions;
  const captured = yield* Effect.try({
    try: () => {
      const descriptors = Object.getOwnPropertyDescriptors(options);
      if (
        Object.keys(descriptors).some(
          (key) =>
            !["facts", "maxJobs", "maxParallel", "actionSources"].includes(key) ||
            !("value" in (descriptors[key] ?? {})),
        )
      )
        throw planningError("plan-limit", parsed.source);
      const inputFacts = options.facts ?? {};
      if (
        Object.getPrototypeOf(inputFacts) !== Object.prototype &&
        Object.getPrototypeOf(inputFacts) !== null
      )
        throw planningError("plan-limit", parsed.source);
      const factDescriptors = Object.getOwnPropertyDescriptors(inputFacts);
      if (
        Object.keys(factDescriptors).length > 12 ||
        Object.values(factDescriptors).some((descriptor) => !("value" in descriptor))
      )
        throw planningError("plan-limit", parsed.source);
      const { secrets, ...jsonFacts } = inputFacts;
      expressionDataFromUnknownSync(jsonFacts, {
        limits: { valueNodes: 20000, valueBytes: 262144, valueDepth: 32 },
      });
      const facts = freezeData({
        ...JSON.parse(JSON.stringify(jsonFacts)),
        ...(secrets === undefined ? {} : { secrets }),
      }) as ContextFacts;
      const sources = options.actionSources ?? [];
      if (
        !Array.isArray(sources) ||
        Object.getPrototypeOf(sources) !== Array.prototype ||
        sources.length > 64 ||
        Reflect.ownKeys(sources).length !== sources.length + 1 ||
        Object.values(Object.getOwnPropertyDescriptors(sources)).some(
          (descriptor) => !("value" in descriptor),
        )
      )
        throw planningError("action-metadata-limit", parsed.source);
      const conditions = Object.freeze(
        Object.fromEntries(parsed.workflow.jobs.map((job) => [job.id.value, job.if.expression])),
      );
      return {
        conditions,
        parsed: { ...parsed, source: Object.freeze({ ...parsed.source }), token: parsed.token.clone() },
        options: Object.freeze({ ...options, facts, actionSources: Object.freeze([...sources]) }),
      };
    },
    catch: () => planningError("plan-limit", parsed.source),
  });
  parsed = captured.parsed;
  options = captured.options;
  yield* admitLimits(options).pipe(mapFailures((error) => planningError(error.code, parsed.source)));
  const jobs = parsed.workflow.jobs.map((job) => ({
    expansionBudget: 0,
    outputNames: (() => {
      const outputs = rawJob(parsed, job.id.value)?.find("outputs");
      return outputs !== undefined && isMapping(outputs)
        ? [...outputs].map((pair) => pair.key.toString())
        : [];
    })(),
    id: job.id.value,
    needs: (job.needs ?? []).map((need) => need.value),
    state: "deferred" as const,
    reason: "context-unavailable" as const,
    outputResolution:
      rawJob(parsed, job.id.value)?.find("outputs") === undefined
        ? ("absent" as const)
        : ("external-job-facts-required" as const),
  }));
  const order = yield* validateJobGraph(
    jobs.map((job) => ({
      ...job,
      source: tokenSource(
        rawJob(parsed, job.id)?.find("needs") ?? rawJob(parsed, job.id) ?? parsed.token,
        parsed.source.file,
      ),
    })),
    parsed.source,
  );
  const { actions, expanding } = yield* assessActions(parsed, options.actionSources ?? []);
  const refused = detectFeatures({
    parsed,
    actionKind: (jobId, stepIndex) => (expanding.has(`${jobId}:${stepIndex}`) ? "composite" : undefined),
  })[0];
  if (refused !== undefined) return yield* Effect.fail(planningError(refused.refusal, refused.source));
  return yield* expandPending(
    { parsed, options, actions, conditions: captured.conditions, cancelled: false },
    order.flatMap((id) => jobs.filter((job) => job.id === id)),
    [],
  );
});
export const advanceSchedule = Effect.fn("ActionsPlanning.advanceSchedule")(function* (
  plan: WorkflowSchedule,
  facts: AdvanceFacts,
) {
  const previous = internals.get(plan);
  if (previous === undefined) return yield* Effect.fail(planningError("plan-invalid"));
  yield* Effect.try({
    try: () =>
      expressionDataFromUnknownSync(facts, {
        limits: { valueNodes: 20000, valueBytes: 262144, valueDepth: 32 },
      }),
    catch: () => planningError("completion-limit", previous.parsed.source),
  });
  if (
    (facts.completions?.length ?? 0) > 256 ||
    (facts.started?.length ?? 0) > 256 ||
    Object.keys(facts.elapsedMs ?? {}).length > 256
  )
    return yield* Effect.fail(planningError("completion-limit", previous.parsed.source));
  const legs = [...plan.legs];
  const seen = new Set<string>();
  let completionOrder = Math.max(0, ...legs.map((leg) => leg.completionOrder ?? 0));
  for (const completion of facts.completions ?? []) {
    const index = legs.findIndex((leg) => leg.id === completion.legId);
    const leg = legs[index];
    if (
      leg === undefined ||
      !["ready", "running", "cancel-requested"].includes(leg.state) ||
      leg.conclusion !== undefined ||
      seen.has(leg.id) ||
      !["success", "failure", "cancelled", "skipped"].includes(completion.outcome)
    )
      return yield* Effect.fail(planningError("completion-invalid", previous.parsed.source));
    seen.add(leg.id);
    const outputs = completion.outputs ?? {};
    const declared = plan.jobs.find((job) => job.id === leg.jobId)?.outputNames;
    if (declared === undefined)
      return yield* Effect.fail(planningError("plan-invalid", previous.parsed.source));
    if (Object.keys(outputs).some((key) => !declared.includes(key)))
      return yield* Effect.fail(planningError("outputs-invalid", previous.parsed.source));
    if (
      Object.keys(outputs).length > 256 ||
      Object.entries(outputs).some(
        ([key, value]) => key.length > 256 || typeof value !== "string" || value.length > 16384,
      ) ||
      Object.values(outputs).reduce((total, value) => total + value.length, 0) > 262144
    )
      return yield* Effect.fail(planningError("completion-limit", previous.parsed.source));
    legs[index] = {
      ...leg,
      state: "completed",
      active: false,
      completionOrder: ++completionOrder,
      outcome: completion.outcome,
      conclusion: completion.outcome === "failure" && leg.continueOnError ? "success" : completion.outcome,
      ...(completion.outputs === undefined ? {} : { outputs: { ...outputs } }),
    };
  }
  for (const fact of facts.resolvedOutputs ?? []) {
    const index = legs.findIndex((leg) => leg.id === fact.legId);
    const leg = legs[index];
    if (
      leg === undefined ||
      leg.state !== "completed" ||
      leg.outputs !== undefined ||
      Object.keys(fact.outputs).length > 256 ||
      Object.entries(fact.outputs).some(
        ([key, value]) => key.length > 256 || typeof value !== "string" || value.length > 16384,
      )
    )
      return yield* Effect.fail(planningError("outputs-invalid", previous.parsed.source));
    if (
      Object.keys(fact.outputs).some(
        (key) => !plan.jobs.find((job) => job.id === leg.jobId)?.outputNames.includes(key),
      )
    )
      return yield* Effect.fail(planningError("outputs-invalid", previous.parsed.source));
    legs[index] = { ...leg, outputs: { ...fact.outputs } };
  }
  for (const id of facts.started ?? []) {
    const index = legs.findIndex((leg) => leg.id === id);
    const leg = legs[index];
    if (leg === undefined || leg.state !== "ready")
      return yield* Effect.fail(planningError("start-invalid", previous.parsed.source));
    legs[index] = { ...leg, state: "running", active: true };
  }
  if (legs.filter((leg) => leg.active).length > (previous.options.maxParallel ?? 4))
    return yield* Effect.fail(planningError("parallel-limit", previous.parsed.source));
  for (const [id, elapsed] of Object.entries(facts.elapsedMs ?? {})) {
    const index = legs.findIndex((leg) => leg.id === id);
    const leg = legs[index];
    if (leg === undefined || !leg.active || !Number.isFinite(elapsed) || elapsed < 0)
      return yield* Effect.fail(planningError("elapsed-invalid", previous.parsed.source));
    if (leg.conclusion === undefined && elapsed >= leg.timeoutMs)
      legs[index] = { ...leg, state: "cancel-requested", cancellation: "timeout" };
  }
  return yield* expandPending(
    { ...previous, cancelled: previous.cancelled || facts.cancelled === true },
    plan.jobs,
    legs,
  );
});
