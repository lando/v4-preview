import { isMapping } from "@actions/workflow-parser";
import { Effect } from "effect";
import { WorkflowAcquisition } from "./acquisition.ts";
import type { ContextFacts } from "./contexts/index.ts";
import { safeText } from "./diagnostics.ts";
import type { GithubActionsWorkflowError } from "./errors.ts";
import { type EventTrigger, selectEvent } from "./events/index.ts";
import { coerceInputs } from "./events/inputs.ts";
import type { GitComparison, ReportedGitComparison } from "./git-comparison.ts";
import { type ReadWorkflow, readWorkflow } from "./inspect.ts";
import { readInventory, unreadWorkflow } from "./inventory.ts";
import { tokenSource } from "./language/template.ts";
import { type AdmittedRequest, type PreparedPlan, admitPlanRequest, preparePlan } from "./plan-admission.ts";
import { assumeGithub, assumeJobs, checkAssumedJobs } from "./plan-assume.ts";
import { type GithubActionsPlanError, planError } from "./plan-errors.ts";
import { type MatrixTally, matrixTally, selectJobs } from "./plan-filter.ts";
import {
  type Projector,
  makeProjector,
  projectAnalysisFailure,
  projectFinding,
  projectJobIntent,
  sourceLocation,
  textOrMarker,
} from "./plan-report.ts";
import type { PlannedWorkflow, WorkflowPlanReport } from "./plan-schema.ts";
import { workflowEventTriggers } from "./planning/events.ts";
import { type JobIntent, analyzeWorkflow } from "./planning/intent.ts";
import { markAssumed } from "./planning/provenance.ts";
import { detectFeatures } from "./planning/registry.ts";

// GitHub supplies `github` and `vars` only partly here: unsupplied members stay unknown.
const contextFacts = Effect.fnUntraced(function* (request: AdmittedRequest, trigger: EventTrigger) {
  const { event } = request;
  const coerced =
    event.name === "workflow_dispatch" || event.name === "workflow_call"
      ? coerceInputs(trigger, request.inputs)
      : ({ status: "coerced", inputs: {} } as const);
  if (coerced.status === "invalid")
    return yield* planError(
      "input-invalid",
      { input: safeText(coerced.input) },
      coerced.problem === "unknown"
        ? trigger.source
        : (trigger.inputs?.[coerced.input]?.source ?? trigger.source),
    );
  const ref = event.ref;
  const tag = ref?.startsWith("refs/tags/") === true;
  const facts: ContextFacts = {
    open: ["github", "vars"],
    vars: request.vars,
    inputs: coerced.inputs,
    github: {
      ...(event.name === "workflow_call" ? {} : { event_name: event.name }),
      ...(ref === undefined
        ? {}
        : { ref, ref_name: ref.replace(/^refs\/(?:heads|tags)\//u, ""), ref_type: tag ? "tag" : "branch" }),
      ...(request.headRef === undefined ? {} : { head_ref: request.headRef }),
      ...(event.baseRef === undefined ? {} : { base_ref: event.baseRef }),
      // A called workflow inherits its caller's ref fields, which the plan cannot infer.
      ...(event.name === "pull_request" || event.name === "workflow_call"
        ? {}
        : { head_ref: "", base_ref: "" }),
      // A called workflow inherits its caller's event. Its own typed
      // inputs are independent and do not replace the caller's payload.
      ...(event.name === "workflow_call"
        ? request.payload === undefined
          ? {}
          : { event: request.payload }
        : {
            event: {
              ...request.payload,
              ...(event.activity === undefined ? {} : { action: event.activity }),
              ...(event.schedule === undefined ? {} : { schedule: event.schedule }),
              ...(event.name === "workflow_dispatch"
                ? {
                    inputs: Object.fromEntries(
                      Object.entries(coerced.inputs).map(([key, value]) => [key, String(value)]),
                    ),
                  }
                : {}),
            },
          }),
    },
  };
  return facts;
});

const planWorkflow = Effect.fnUntraced(function* (
  request: AdmittedRequest,
  read: ReadWorkflow,
  context: { readonly projector: Projector; readonly tally: MatrixTally },
): Effect.fn.Return<PlannedWorkflow, GithubActionsPlanError> {
  const { row, parsed } = read;
  const base = {
    source: row.source,
    ...(row.name === undefined ? {} : { name: row.name }),
    inspection: row.status,
    jobs: [],
    findings: [],
    diagnostics: row.diagnostics,
    diagnosticsTruncated: row.diagnosticsTruncated,
  } satisfies PlannedWorkflow;
  if (parsed === undefined) return base;
  const file = parsed.source.file;
  const jobAssumptions = yield* assumeJobs(parsed, request.assumptions);
  const on = isMapping(parsed.token) ? parsed.token.find("on") : undefined;
  const triggers = workflowEventTriggers(parsed);
  const decision = selectEvent(triggers, request.event, tokenSource(on ?? parsed.token, file));
  if (decision.status === "invalid") return yield* planError(decision.reason, {}, decision.source);
  const declared = triggers.find((candidate) => candidate.name === request.event.name);
  // An unmatched schedule lists its declared crons so the caller can name the one that fired.
  const crons =
    decision.status !== "matched" && declared?.schedules !== undefined
      ? declared.schedules.map((cron) => textOrMarker(context.projector, cron))
      : undefined;
  const trigger = {
    status: decision.status,
    reason: decision.reason,
    source: sourceLocation(decision.source),
    ...(decision.status === "undetermined" ? { remediation: decision.remediation } : {}),
    ...(crons === undefined ? {} : { crons }),
  };
  if (decision.status !== "matched" || declared === undefined) return { ...base, trigger };
  const findings = detectFeatures({ parsed });
  const requiredSecrets = Object.entries(declared.secrets ?? {})
    .filter(([, secret]) => secret.required)
    .map(([name]) => safeText(name));
  const matched = {
    ...base,
    trigger,
    ...(requiredSecrets.length === 0 ? {} : { requiredSecrets }),
  };
  const facts = yield* contextFacts(request, declared);
  const analysis = yield* analyzeWorkflow(
    parsed,
    { ...facts, github: yield* assumeGithub(facts.github ?? {}, request.assumptions) },
    jobAssumptions,
  ).pipe(Effect.result);
  if (analysis._tag === "Failure")
    return {
      ...matched,
      analysis: { status: "failed", diagnostics: [projectAnalysisFailure(analysis.failure)] },
      findings: findings.map(projectFinding),
    };
  yield* checkAssumedJobs(analysis.success, request.assumptions);
  // Provenance: the same analysis without the assumptions shows which decisions needed them.
  let intents: readonly JobIntent[] = analysis.success;
  if (request.assumptions.length > 0) {
    const baseline = yield* analyzeWorkflow(parsed, facts).pipe(Effect.result);
    intents = markAssumed(intents, baseline._tag === "Success" ? baseline.success : []);
  }
  const jobs = [];
  for (const intent of selectJobs(request, intents, context.tally))
    jobs.push(yield* projectJobIntent(context.projector, file, intent, findings));
  return {
    ...matched,
    analysis: { status: "planned" },
    jobs,
    findings: findings.filter((finding) => finding.jobId === undefined).map(projectFinding),
  };
});

const reportComparison = (comparison: GitComparison): ReportedGitComparison => {
  const source = "caller-supplied-local-git";
  const { head } = comparison;
  if ("before" in comparison) {
    const before = { ref: safeText(comparison.before.ref), commit: comparison.before.commit };
    if (!("commitCount" in comparison)) return { source, head, before, pathFilters: comparison.pathFilters };
    return {
      source,
      head,
      before,
      commitCount: comparison.commitCount,
      ...("pathFilters" in comparison ? { pathFilters: comparison.pathFilters } : {}),
    };
  }
  const { base, mergeBase } = comparison;
  return {
    source,
    head,
    mergeBase,
    base: {
      ref: safeText(base.ref),
      commit: base.commit,
      ...(base.branch === undefined ? {} : { branch: safeText(base.branch) }),
    },
  };
};

const planWorkflowsWithAcquisition = Effect.fn("GithubActions.planWorkflows")(function* (
  prepared: PreparedPlan,
  comparison?: GitComparison,
): Effect.fn.Return<
  WorkflowPlanReport,
  GithubActionsPlanError | GithubActionsWorkflowError,
  WorkflowAcquisition
> {
  const request = yield* admitPlanRequest(prepared, comparison);
  const entries = yield* readInventory({
    root: request.root,
    ...(request.workflow === undefined ? {} : { workflow: request.workflow }),
  });
  const projector = yield* makeProjector();
  const reads: ReadWorkflow[] = [];
  for (const entry of entries)
    reads.push(
      entry.status === "read"
        ? yield* readWorkflow(entry.name, entry.content)
        : { row: unreadWorkflow(entry) },
    );
  // With --job, only workflows that declare that job are shown and counted.
  const selected =
    request.job === undefined
      ? reads
      : reads.filter((read) => read.parsed?.workflow.jobs.some((job) => job.id.value === request.job));
  if (request.job !== undefined && selected.length === 0) return yield* planError("job-not-found");
  const context = { projector, tally: matrixTally() };
  const workflows: PlannedWorkflow[] = [];
  for (const read of selected) workflows.push(yield* planWorkflow(request, read, context));
  if (request.matrix.length > 0 && context.tally.known && context.tally.matched === 0)
    return yield* planError("matrix-no-match", { axes: [...context.tally.axes].map(safeText) });
  const count = (predicate: (workflow: PlannedWorkflow) => boolean) => workflows.filter(predicate).length;
  const { event } = request;
  return {
    assessment: "execution-unassessed",
    event: {
      name: event.name,
      mode: request.mode,
      ...(event.ref === undefined ? {} : { ref: safeText(event.ref) }),
      ...(event.baseRef === undefined ? {} : { baseRef: safeText(event.baseRef) }),
      ...(event.activity === undefined ? {} : { activity: safeText(event.activity) }),
      ...(event.schedule === undefined ? {} : { schedule: safeText(event.schedule) }),
      changedFiles:
        event.changedFiles === undefined
          ? "unknown"
          : event.changedFiles.length === 0
            ? "empty"
            : event.changedFiles.length,
      ...(request.comparison === undefined ? {} : { gitComparison: reportComparison(request.comparison) }),
      vars: Object.keys(request.vars).map(safeText),
      assumptions: request.assumptions.map((assumption) => safeText(assumption.path)),
    },
    workflows,
    summary: {
      workflows: workflows.length,
      matched: count((workflow) => workflow.trigger?.status === "matched"),
      notMatched: count((workflow) => workflow.trigger?.status === "not-matched"),
      undetermined: count((workflow) => workflow.trigger?.status === "undetermined"),
      failed: count((workflow) => workflow.inspection === "failed" || workflow.analysis?.status === "failed"),
      uninspected: count((workflow) => workflow.inspection === "uninspected"),
      jobs: workflows.reduce((total, workflow) => total + workflow.jobs.length, 0),
      legs: workflows.reduce(
        (total, workflow) => total + workflow.jobs.reduce((legs, job) => legs + job.legCount, 0),
        0,
      ),
    },
    inventoryComplete: reads.every((read) => read.row.status === "inspected"),
    truncated: projector.budget.truncated || workflows.some((workflow) => workflow.diagnosticsTruncated),
  };
});

export { preparePlan };

export const planPrepared = (prepared: PreparedPlan, comparison?: GitComparison) =>
  planWorkflowsWithAcquisition(prepared, comparison).pipe(Effect.provide(WorkflowAcquisition.layer));

export const planWorkflowsFromInput = (input: unknown) =>
  preparePlan(input).pipe(Effect.flatMap(planPrepared));
