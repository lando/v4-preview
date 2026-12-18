import {
  type UiBlock,
  type UiDocument,
  type UiKvItem,
  type UiListItem,
  type UiRow,
  type UiSection,
  type UiTone,
  uiDocument,
  uiKv,
  uiList,
  uiRows,
  uiSection,
} from "@lando/sdk/ui";
import { safeText } from "./diagnostics.ts";
import type { PlannedJob, PlannedWorkflow, WorkflowPlanReport } from "./plan-schema.ts";
import {
  count,
  describeDiagnosticUiRows,
  describeDiagnostics,
  list,
  reference,
  shortList,
  wrap,
} from "./render.ts";

// Data-derived strings pass through safeText (idempotent); prose wraps at 78 columns.
type Reason = NonNullable<PlannedWorkflow["trigger"]>["reason"];
const reasons: Record<Reason, string> = {
  "event-matched": "matched",
  "event-not-declared": "does not declare this event",
  "branch-filter": "no branches pattern matches the branch",
  "branch-ignore": "a branches-ignore pattern matches the branch",
  "tag-filter": "no tags pattern matches the tag",
  "tag-ignore": "a tags-ignore pattern matches the tag",
  "ref-kind": "filters only the other ref kind (branches or tags)",
  "path-filter": "paths filter matched no changed file",
  "path-ignore": "paths-ignore covers every changed file",
  "activity-filter": "types filter does not include this activity",
  "schedule-not-declared": "no declared cron equals the --schedule value",
  "changed-files-required": "paths filter needs the changed files",
  "schedule-required": "schedule trigger needs the cron that fired",
  "filter-unsupported": "a filter cannot be evaluated locally",
};
// The unresolved paths, then any root no path names; `job-status` is the status functions.
const waitsOn = (unresolved: {
  readonly depends?: readonly string[];
  readonly references?: readonly string[];
}): string => {
  const references = unresolved.references ?? [];
  const named = new Set(references.map((path) => /^[^.[]+/u.exec(path)?.[0].toLowerCase()));
  const items = [
    ...references,
    ...(unresolved.depends ?? [])
      .filter((root) => !named.has(root))
      .map((root) => (root === "job-status" ? "the needed jobs' results" : root)),
  ];
  return items.length === 0 ? "runtime facts" : list(items);
};

const describeTarget = (event: WorkflowPlanReport["event"]): string => {
  switch (event.name) {
    case "push":
      return ` to ${safeText(event.ref ?? "")}`;
    case "pull_request":
      return ` against ${safeText(event.baseRef ?? "")} (${safeText(event.activity ?? "")})`;
    case "workflow_dispatch":
      return event.ref === undefined ? "" : ` on ${safeText(event.ref)}`;
    case "schedule":
      return event.schedule === undefined ? "" : ` for '${safeText(event.schedule)}'`;
    case "workflow_call":
      return "";
    default: {
      const exhaustive: never = event.name;
      return exhaustive;
    }
  }
};

const describeCause = (because: PlannedJob["condition"]["because"]): string => {
  if (because === undefined || because.length === 0) return "condition is false";
  const jobs = shortList(because.map(({ job }) => job));
  return because.every(({ result }) => result === "skipped")
    ? `${jobs} ${because.length === 1 ? "is" : "are"} skipped`
    : `${jobs} did not succeed`;
};
const describeRunner = (job: PlannedJob): string => {
  switch (job.strategy.status) {
    case "not-applicable":
      return `skipped: ${describeCause(job.condition.because)}`;
    case "not-expanded":
      return "reusable workflow (not fetched)";
    case "runtime":
      return "runtime matrix";
    case "known": {
      const runsOn = job.legs[0]?.runsOn;
      if (runsOn === undefined) return "no legs";
      if (runsOn.status === "runtime") return "runtime runner";
      const group = runsOn.group === undefined ? [] : [`group ${safeText(runsOn.group)}`];
      return [...group, list(runsOn.labels)].filter((part) => part !== "").join(", ");
    }
    default: {
      const exhaustive: never = job.strategy.status;
      return exhaustive;
    }
  }
};
const describeCondition = (job: PlannedJob): string => {
  switch (job.condition.status) {
    case "always":
    case "never":
      return "";
    case "when-needs-succeed":
      return `when ${shortList(job.needs)} ${job.needs.length === 1 ? "succeeds" : "succeed"}`;
    case "runtime":
      return "runtime condition";
    default: {
      const exhaustive: never = job.condition.status;
      return exhaustive;
    }
  }
};
const describeLegs = (job: PlannedJob): string => {
  if (
    job.strategy.status !== "known" ||
    (job.legCount === 1 && Object.keys(job.legs[0]?.matrix ?? {}).length === 0)
  )
    return "";
  const names = job.legs.map((leg) => (leg.name.status === "known" ? leg.name.value : "dynamic name"));
  return `${count(job.legCount, "leg")}${names.length === 0 ? "" : `: ${shortList(names)}`}`;
};
const describeUnresolved = (job: PlannedJob): string[] => {
  const runsOn = job.legs[0]?.runsOn;
  return [
    ...(job.condition.status === "runtime" ? [`condition waits on ${waitsOn(job.condition)}`] : []),
    ...(job.strategy.status === "runtime" ? [`matrix waits on ${waitsOn(job.strategy)}`] : []),
    ...(runsOn?.status === "runtime" ? [`runner waits on ${waitsOn(runsOn)}`] : []),
  ].flatMap((line) => wrap(line, "    "));
};
const describeFindings = (findings: PlannedWorkflow["findings"]): string[] =>
  findings.flatMap((finding) => [
    `  finding: ${finding.feature} (${reference(finding.source)})`,
    ...wrap(safeText(finding.remediation), "    "),
  ]);

const describeTrigger = (workflow: PlannedWorkflow): string[] => {
  const trigger = workflow.trigger;
  if (trigger === undefined || trigger.status === "matched") return [];
  // A schedule row names its declared crons; the caller picks the one that fired.
  const fix =
    trigger.crons === undefined
      ? trigger.remediation
      : `declares ${trigger.crons.map((cron) => `'${safeText(cron)}'`).join(", ")}; pass --schedule '<cron>'`;
  return [
    `  ${reasons[trigger.reason]} (${reference(trigger.source)})`,
    ...(fix === undefined ? [] : wrap(safeText(fix), "    ")),
  ];
};
// Rows that only say "this workflow does not declare the event" collapse into one line.
const undeclared = (workflow: PlannedWorkflow) => workflow.trigger?.reason === "event-not-declared";
const describeUndeclared = (workflows: readonly PlannedWorkflow[], event: string): string[] =>
  workflows.length === 0
    ? []
    : [
        "",
        ...wrap(
          `${count(workflows.length, "workflow")} ${workflows.length === 1 ? "does" : "do"} not declare ${event}: ${shortList(
            workflows.map((workflow) => workflow.source.workflow.replace(/^\.github\/workflows\//u, "")),
          )}`,
          "",
        ),
      ];
const describeAnalysis = (workflow: PlannedWorkflow): string[] =>
  (workflow.analysis?.diagnostics ?? []).flatMap((item) => [
    `  ${reference(item.source)}  ${item.code}${item.cycle === undefined ? "" : `: ${item.cycle.map(safeText).join(" -> ")}`}`,
    ...wrap(safeText(item.remediation), "    "),
  ]);
const assumed = (job: PlannedJob): string =>
  job.condition.assumed === true ||
  job.strategy.assumed === true ||
  job.legs.some((leg) => leg.assumed === true)
    ? "(assumed)"
    : "";
const describeJobs = (workflow: PlannedWorkflow): string[] => {
  const width = workflow.jobs.reduce((max, job) => Math.max(max, safeText(job.id).length), 0);
  return workflow.jobs.flatMap((job) => [
    `  ${[
      safeText(job.id).padEnd(width),
      describeRunner(job),
      describeCondition(job),
      describeLegs(job),
      assumed(job),
    ]
      .filter((part) => part !== "")
      .join("  ")}`,
    ...describeUnresolved(job),
    ...describeFindings(job.findings),
  ]);
};
const workflowStatus = (workflow: PlannedWorkflow): string => {
  switch (workflow.inspection) {
    case "uninspected":
      return "not inspected";
    case "failed":
      return `${count(workflow.diagnostics.length, "error")}${workflow.diagnosticsTruncated ? "+" : ""}`;
    case "inspected":
      return workflow.trigger === undefined
        ? "inspected"
        : workflow.trigger.status === "matched" && workflow.analysis?.status === "failed"
          ? "matched, not planned"
          : workflow.trigger.status.replace("-", " ");
    default: {
      const exhaustive: never = workflow.inspection;
      return exhaustive;
    }
  }
};
const describeWorkflow = (workflow: PlannedWorkflow): string[] => [
  `${safeText(workflow.source.workflow)}${workflow.name === undefined ? "" : `  ${safeText(workflow.name)}`}  ${workflowStatus(workflow)}`,
  ...describeDiagnostics(workflow),
  ...describeTrigger(workflow),
  ...describeAnalysis(workflow),
  ...describeJobs(workflow),
  ...describeFindings(workflow.findings),
  ...(workflow.requiredSecrets === undefined
    ? []
    : [`  requires secrets: ${list(workflow.requiredSecrets)}`]),
];

const describeComparison = ({ gitComparison, changedFiles }: WorkflowPlanReport["event"]): string[] => {
  if (gitComparison === undefined) return [];
  const files =
    changedFiles === "empty"
      ? "no files"
      : changedFiles === "unknown"
        ? "unknown files"
        : count(changedFiles, "file");
  if ("before" in gitComparison) {
    const range = `${safeText(gitComparison.before.ref)}..HEAD`;
    if (!("commitCount" in gitComparison))
      return wrap(`Git tips: ${range}. Tag pushes skip path filters. No changed paths were read.`, "");
    const commits = count(gitComparison.commitCount, "commit");
    return wrap(
      "pathFilters" in gitComparison
        ? `Changes from git: ${range} (${commits}). Above 1,000 commits, matching workflows always run regardless of path filters.`
        : `Changes from git: ${range} (${commits}, ${files}).`,
      "",
    );
  }
  return wrap(`Changes from git: ${safeText(gitComparison.base.ref)}...HEAD (${files}).`, "");
};

const plannedWorkflowTone = (workflow: PlannedWorkflow): UiTone => {
  if (workflow.inspection === "failed" || workflow.analysis?.status === "failed") return "error";
  if (workflow.inspection === "uninspected" || workflow.trigger?.status === "undetermined") return "warn";
  if (workflow.trigger?.status === "matched") return "ok";
  return "info";
};

const plannedJobTone = (job: PlannedJob): UiTone => {
  if (job.findings.length > 0) return "warn";
  if (job.strategy.status === "not-applicable") return "skipped";
  if (
    job.condition.status === "runtime" ||
    job.strategy.status === "runtime" ||
    job.strategy.status === "not-expanded" ||
    job.legs[0]?.runsOn.status === "runtime"
  ) {
    return "warn";
  }
  return "ok";
};

export const buildPlanDocument = (report: WorkflowPlanReport): UiDocument => {
  const { summary, event } = report;
  const parts = [
    `${summary.matched} matched`,
    `${summary.notMatched} not matched`,
    `${summary.undetermined} undetermined`,
  ];
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.uninspected > 0) parts.push(`${summary.uninspected} not inspected`);

  const kv: UiKvItem[] = [
    { label: "Summary", value: `${count(summary.workflows, "workflow")}: ${parts.join(", ")}` },
  ];
  const comparisonLines = describeComparison(event);
  if (comparisonLines.length > 0) {
    kv.push({ label: "Git changes", value: comparisonLines.join(" ") });
  }
  if (event.assumptions.length > 0) {
    kv.push({ label: "Assumptions", value: list(event.assumptions) });
  }

  const sections: UiSection[] = report.workflows
    .filter((workflow) => !undeclared(workflow))
    .map((workflow) => {
      const blocks: UiBlock[] = [];
      const diagRows = describeDiagnosticUiRows(workflow);
      if (diagRows.length > 0) blocks.push(uiRows(diagRows));

      if (workflow.trigger !== undefined && workflow.trigger.status !== "matched") {
        const trigger = workflow.trigger;
        const fix =
          trigger.crons === undefined
            ? trigger.remediation
            : `declares ${trigger.crons.map((cron) => `'${safeText(cron)}'`).join(", ")}; pass --schedule '<cron>'`;
        blocks.push(
          uiRows([
            {
              label: reference(trigger.source),
              tone: trigger.status === "undetermined" ? "warn" : "info",
              value: reasons[trigger.reason],
              ...(fix === undefined ? {} : { remedy: safeText(fix) }),
            },
          ]),
        );
      }

      const analysisDiagnostics = workflow.analysis?.diagnostics ?? [];
      if (analysisDiagnostics.length > 0) {
        blocks.push(
          uiRows(
            analysisDiagnostics.map((item) => ({
              label: reference(item.source),
              tone: "error" as const,
              value: `${item.code}${item.cycle === undefined ? "" : `: ${item.cycle.map(safeText).join(" -> ")}`}`,
              remedy: safeText(item.remediation),
            })),
          ),
        );
      }

      if (workflow.jobs.length > 0) {
        const jobRows: UiRow[] = workflow.jobs.map((job) => {
          const runsOn = job.legs[0]?.runsOn;
          const unresolved = [
            ...(job.condition.status === "runtime" ? [`condition waits on ${waitsOn(job.condition)}`] : []),
            ...(job.strategy.status === "runtime" ? [`matrix waits on ${waitsOn(job.strategy)}`] : []),
            ...(runsOn?.status === "runtime" ? [`runner waits on ${waitsOn(runsOn)}`] : []),
          ];
          const findingNotes = job.findings.map(
            (finding) =>
              `${finding.feature} (${reference(finding.source)}): ${safeText(finding.remediation)}`,
          );
          const value = [describeRunner(job), describeCondition(job), describeLegs(job), assumed(job)]
            .filter((part) => part !== "")
            .join(" · ");
          const details = [...unresolved, ...findingNotes];
          return {
            label: safeText(job.id),
            tone: plannedJobTone(job),
            value,
            ...(details.length === 0 ? {} : { detail: details.join("; ") }),
          };
        });
        blocks.push(uiRows(jobRows));
      }

      if (workflow.findings.length > 0) {
        blocks.push(
          uiRows(
            workflow.findings.map((finding) => ({
              label: `${finding.feature} (${reference(finding.source)})`,
              tone: "warn" as const,
              remedy: safeText(finding.remediation),
            })),
          ),
        );
      }

      if (workflow.requiredSecrets !== undefined) {
        blocks.push(uiKv([{ label: "Required secrets", value: list(workflow.requiredSecrets) }]));
      }

      const name = workflow.name === undefined ? "" : ` · ${safeText(workflow.name)}`;
      return uiSection(`${safeText(workflow.source.workflow)}${name} (${workflowStatus(workflow)})`, blocks, {
        tone: plannedWorkflowTone(workflow),
      });
    });

  const undeclaredWorkflows = report.workflows.filter(undeclared);
  const notes: UiListItem[] = [
    ...(undeclaredWorkflows.length === 0
      ? []
      : [
          {
            text: `${count(undeclaredWorkflows.length, "workflow")} ${undeclaredWorkflows.length === 1 ? "does" : "do"} not declare ${event.name}: ${shortList(
              undeclaredWorkflows.map((workflow) =>
                workflow.source.workflow.replace(/^\.github\/workflows\//u, ""),
              ),
            )}`,
            muted: true,
          },
        ]),
    {
      text: "Matched against local YAML only; nothing was executed or fetched. GitHub delivery, default-branch rules, approvals, and repository settings were not checked.",
      muted: true,
    },
    ...(event.gitComparison === undefined
      ? []
      : [
          {
            text:
              "before" in event.gitComparison
                ? "The previous tip is caller-supplied. Workflow files come from the working tree."
                : "Changed files are the committed changes since the merge base; workflow files come from the working tree.",
            muted: true,
          },
        ]),
    ...(event.assumptions.length === 0
      ? []
      : [
          {
            text: "Rows marked (assumed) hold only under the --assume facts, not the event alone.",
            muted: true,
          },
        ]),
    ...(report.truncated
      ? [{ text: "Some values or legs were left out to fit the report budget.", tone: "warn" as const }]
      : []),
  ];

  const tone: UiTone =
    summary.failed > 0
      ? "error"
      : summary.undetermined > 0 || summary.uninspected > 0 || report.truncated
        ? "warn"
        : "ok";
  return uiDocument({
    title: "GitHub Actions plan (offline)",
    tone,
    subtitle: `${event.mode} ${event.name}${describeTarget(event)}`,
    blocks: [uiKv(kv), uiList(notes)],
    ...(sections.length === 0 ? {} : { sections }),
  });
};

export const renderPlan = (report: WorkflowPlanReport): string => {
  const { summary, event } = report;
  const parts = [
    `${summary.matched} matched`,
    `${summary.notMatched} not matched`,
    `${summary.undetermined} undetermined`,
  ];
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.uninspected > 0) parts.push(`${summary.uninspected} not inspected`);
  return [
    `GitHub Actions plan (offline): ${event.mode} ${event.name}${describeTarget(event)}`,
    ...describeComparison(event),
    `${count(summary.workflows, "workflow")}: ${parts.join(", ")}`,
    ...(event.assumptions.length === 0 ? [] : wrap(`Assuming ${list(event.assumptions)}.`, "")),
    ...report.workflows
      .filter((workflow) => !undeclared(workflow))
      .flatMap((workflow) => ["", ...describeWorkflow(workflow)]),
    ...describeUndeclared(report.workflows.filter(undeclared), event.name),
    "",
    ...wrap(
      "Matched against local YAML only; nothing was executed or fetched. GitHub delivery, default-branch rules, approvals, and repository settings were not checked.",
      "",
    ),
    ...(event.gitComparison === undefined
      ? []
      : wrap(
          "before" in event.gitComparison
            ? "The previous tip is caller-supplied. Workflow files come from the working tree."
            : "Changed files are the committed changes since the merge base; workflow files come from the working tree.",
          "",
        )),
    ...(event.assumptions.length === 0
      ? []
      : wrap("Rows marked (assumed) hold only under the --assume facts, not the event alone.", "")),
    ...(report.truncated ? wrap("Some values or legs were left out to fit the report budget.", "") : []),
  ].join("\n");
};
