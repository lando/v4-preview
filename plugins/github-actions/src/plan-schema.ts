import { mapFailures } from "@lando/sdk/command-result";
import { SchemaNotCredentialAnnotationId } from "@lando/sdk/schema";
import { Schema, type SchemaIssue } from "effect";
import { GitComparison, ReportedGitComparison, maxChangedFiles } from "./git-comparison.ts";
import {
  InspectionStep,
  PathText,
  SourceLocation,
  WorkflowDiagnostic,
  WorkflowPath,
} from "./inspection-schema.ts";
import { ContextRoot, languageCodes } from "./language/errors.ts";
import { planError } from "./plan-errors.ts";
import { PlanningCode } from "./planning/errors.ts";

// ==== Planning input: one simulated or supplied event. CLI and library share it.
export const PlanEventName = Schema.Literals([
  "push",
  "pull_request",
  "workflow_dispatch",
  "workflow_call",
  "schedule",
]);
export type PlanEventName = typeof PlanEventName.Type;
const Text = Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\p{Cc}\p{Cf}]*$/u));
const Texts = (maximum: number) => Schema.Array(Text).check(Schema.isMaxLength(maximum));
export const PlanWorkflowsOptions = Schema.Struct({
  root: PathText,
  workflow: Schema.optionalKey(WorkflowPath),
  event: PlanEventName,
  ref: Schema.optionalKey(Text),
  baseRef: Schema.optionalKey(Text),
  activity: Schema.optionalKey(Text),
  /** Paths changed by the event; at least one. A known-empty diff is `noChangedFiles`. */
  changedFiles: Schema.optionalKey(Texts(maxChangedFiles)),
  noChangedFiles: Schema.optionalKey(Schema.Boolean),
  /**
   * Local changes from `readGitChanges`. A pull request can also infer its target branch.
   * Pushes require the pushed ref separately. The plan echoes the comparison unverified.
   */
  gitComparison: Schema.optionalKey(GitComparison),
  /** `name=value` pairs, coerced per the workflow's declared inputs. */
  inputs: Schema.optionalKey(Texts(100)),
  /** `name=value` pairs for the `vars` context. Unsupplied names stay unknown. */
  vars: Schema.optionalKey(Texts(1000)),
  schedule: Schema.optionalKey(Text),
  eventPath: Schema.optionalKey(PathText),
  job: Schema.optionalKey(Text),
  /** `axis=value` filters for the selected job's matrix legs. */
  matrix: Schema.optionalKey(Texts(64)),
  /** `path=value` what-if facts the event cannot supply; `needs` paths require `workflow`. */
  assume: Schema.optionalKey(Texts(64)),
});
export type PlanWorkflowsOptions = typeof PlanWorkflowsOptions.Type;
export const decodePlanWorkflowsOptions = (input: unknown) =>
  Schema.decodeUnknownEffect(PlanWorkflowsOptions)(input, { onExcessProperty: "error" }).pipe(
    mapFailures((error) => planError(planOptionsReason(error.issue))),
  );
const planOptionsReason = (issue: SchemaIssue.Issue): "invalid-event" | "invalid-options" => {
  switch (issue._tag) {
    case "Pointer":
      return issue.path[0] === "event" ? "invalid-event" : "invalid-options";
    case "Composite":
      return issue.issues.some((item) => planOptionsReason(item) === "invalid-event")
        ? "invalid-event"
        : "invalid-options";
    default:
      return "invalid-options";
  }
};

// ==== Report: three independent dimensions per workflow (inspection, trigger, analysis).
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Depends = Schema.Array(ContextRoot);
/** Context paths a runtime decision may read whose values are unknown; evaluation may stop sooner. */
const References = Schema.Array(Schema.String);
/** The decision holds only under the `--assume` facts: without them it stays undecided. */
const Assumed = Schema.optionalKey(Schema.Literal(true));
export const TriggerReason = Schema.Literals([
  "event-matched",
  "event-not-declared",
  "branch-filter",
  "branch-ignore",
  "tag-filter",
  "tag-ignore",
  "ref-kind",
  "path-filter",
  "path-ignore",
  "activity-filter",
  "schedule-not-declared",
  "changed-files-required",
  "schedule-required",
  "filter-unsupported",
]);
export const WorkflowTrigger = Schema.Struct({
  status: Schema.Literals(["matched", "not-matched", "undetermined"]),
  reason: TriggerReason,
  source: SourceLocation,
  remediation: Schema.optionalKey(Schema.String),
  /** For an unmatched schedule trigger: the cron expressions the workflow declares. */
  crons: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const FeatureFinding = Schema.Struct({
  feature: Schema.Literals([
    "concurrency",
    "environment",
    "snapshot",
    "oidc-token",
    "reusable-workflow",
    "composite-action",
    "step-kind",
  ]),
  scope: Schema.Literals(["workflow", "job", "step"]),
  source: SourceLocation,
  assessment: Schema.Literal("unsupported"),
  remediation: Schema.String,
});
export type FeatureFinding = typeof FeatureFinding.Type;
export const AnalysisDiagnostic = Schema.Struct({
  code: Schema.Union([PlanningCode, Schema.Literals(languageCodes)]),
  source: SourceLocation,
  /** For `needs-cycle`: job IDs around the cycle, the first repeated last. */
  cycle: Schema.optionalKey(Schema.Array(Schema.String)),
  remediation: Schema.String,
});
export type AnalysisDiagnostic = typeof AnalysisDiagnostic.Type;
export const JobCondition = Schema.Struct({
  status: Schema.Literals(["always", "never", "when-needs-succeed", "runtime"]),
  depends: Schema.optionalKey(Depends),
  references: Schema.optionalKey(References),
  source: Schema.optionalKey(SourceLocation),
  assumed: Assumed,
  /** For `never`: the jobs whose known end, not the job's own expression alone, decided it. */
  because: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ job: Schema.String, result: Schema.Literals(["failure", "cancelled", "skipped"]) }),
    ),
  ),
});
export const JobStrategy = Schema.Struct({
  status: Schema.Literals(["known", "runtime", "not-applicable", "not-expanded"]),
  depends: Schema.optionalKey(Depends),
  references: Schema.optionalKey(References),
  failFast: Schema.optionalKey(Schema.Boolean),
  maxParallel: Schema.optionalKey(Count),
  assumed: Assumed,
});
const Runtime = Schema.Struct({
  status: Schema.Literal("runtime"),
  depends: Depends,
  references: Schema.optionalKey(References),
});
export const PlannedLeg = Schema.Struct({
  name: Schema.Union([Schema.Struct({ status: Schema.Literal("known"), value: Schema.String }), Runtime]),
  matrix: Schema.Record(Schema.String, Schema.Json),
  /** Matrix axes whose values exceeded the report's per-value bounds and were left out. */
  omitted: Schema.optionalKey(Schema.Array(Schema.String)),
  runsOn: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("known"),
      labels: Schema.Array(Schema.String),
      group: Schema.optionalKey(Schema.String),
    }),
    Runtime,
  ]),
  timeoutMinutes: Schema.optionalKey(Schema.Number),
  continueOnError: Schema.optionalKey(Schema.Boolean),
  assumed: Assumed,
});
export type PlannedLeg = typeof PlannedLeg.Type;
export const PlannedStep = Schema.Struct({
  source: SourceLocation,
  category: InspectionStep.fields.category,
  uses: Schema.optionalKey(Schema.String),
});
export const PlannedJob = Schema.Struct({
  id: Schema.String,
  source: SourceLocation,
  kind: Schema.Literals(["job", "reusable-workflow"]),
  needs: Schema.Array(Schema.String),
  condition: JobCondition,
  strategy: JobStrategy,
  /** Every expanded leg; `legs` may hold fewer when the report budget ran out. */
  legCount: Count,
  legs: Schema.Array(PlannedLeg),
  steps: Schema.Array(PlannedStep),
  findings: Schema.Array(FeatureFinding),
});
export type PlannedJob = typeof PlannedJob.Type;
export const PlannedWorkflow = Schema.Struct({
  source: SourceLocation,
  name: Schema.optionalKey(Schema.String),
  inspection: Schema.Literals(["inspected", "failed", "uninspected"]),
  trigger: Schema.optionalKey(WorkflowTrigger),
  analysis: Schema.optionalKey(
    Schema.Struct({
      status: Schema.Literals(["planned", "failed"]),
      diagnostics: Schema.optionalKey(Schema.Array(AnalysisDiagnostic)),
    }),
  ),
  jobs: Schema.Array(PlannedJob),
  findings: Schema.Array(FeatureFinding),
  // Names only.
  requiredSecrets: Schema.optionalKey(
    Schema.Array(Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true })),
  ),
  diagnostics: Schema.Array(WorkflowDiagnostic),
  diagnosticsTruncated: Schema.Boolean,
});
export type PlannedWorkflow = typeof PlannedWorkflow.Type;
export const WorkflowPlanReport = Schema.Struct({
  assessment: Schema.Literal("execution-unassessed"),
  event: Schema.Struct({
    name: PlanEventName,
    mode: Schema.Literals(["simulated", "supplied"]),
    ref: Schema.optionalKey(Schema.String),
    baseRef: Schema.optionalKey(Schema.String),
    activity: Schema.optionalKey(Schema.String),
    schedule: Schema.optionalKey(Schema.String),
    changedFiles: Schema.Union([Schema.Literals(["unknown", "empty"]), Count]),
    gitComparison: Schema.optionalKey(ReportedGitComparison),
    vars: Schema.Array(Schema.String),
    /** The `--assume` paths, never their values. Non-empty makes the report a what-if. */
    assumptions: Schema.Array(Schema.String),
  }),
  workflows: Schema.Array(PlannedWorkflow),
  summary: Schema.Struct({
    workflows: Count,
    matched: Count,
    notMatched: Count,
    undetermined: Count,
    failed: Count,
    uninspected: Count,
    jobs: Count,
    legs: Count,
  }),
  /** No workflow file was left uninspected or failed inspection. */
  inventoryComplete: Schema.Boolean,
  /** Some diagnostics, values, or legs were cut to fit the report budgets. */
  truncated: Schema.Boolean,
});
export type WorkflowPlanReport = typeof WorkflowPlanReport.Type;
