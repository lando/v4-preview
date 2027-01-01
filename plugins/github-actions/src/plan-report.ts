import { isActionStep } from "@actions/workflow-parser/model/type-guards";
import type { WorkflowJob } from "@actions/workflow-parser/model/workflow-template";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { parseActionReference } from "./actions/source/index.ts";
import { location, safeText } from "./diagnostics.ts";
import type { SourceLocation } from "./inspection-schema.ts";
import type { LanguageError, LanguageSource } from "./language/errors.ts";
import type { AnalysisDiagnostic, FeatureFinding, PlannedJob, PlannedLeg } from "./plan-schema.ts";
import type { PlanningError } from "./planning/errors.ts";
import type { JobIntent, LegIntent } from "./planning/intent.ts";
import type { Unresolved } from "./planning/job-evaluation.ts";
import type { MatrixValue } from "./planning/matrix.ts";
import type { Finding } from "./planning/registry.ts";
import { projectJob, tokenLocation } from "./projection.ts";

// Projection is the sensitive-data boundary: evaluated strings pass the canonical
// redactor under per-value bounds, and anything that cannot is left out, never guessed.
const reportLimits = { valueBytes: 512, valueDepth: 4, aggregateBytes: 1024 * 1024 } as const;
export const OMITTED = "[omitted]" as const;
export interface ValueRedactor {
  /** Redact within a byte bound; `undefined` means the value cannot fit and is left out. */
  readonly redactStringBounded: (text: string, maxBytes: number) => string | undefined;
}
export interface ReportBudget {
  remaining: number;
  truncated: boolean;
}
export interface Projector {
  readonly redactor: ValueRedactor;
  readonly budget: ReportBudget;
}
/** A projector over the given redactor, or the SDK secrets redactor, which must offer a bounded mode. */
export const makeProjector = (redactor?: ValueRedactor): Effect.Effect<Projector> => {
  const redactStringBounded = redactor?.redactStringBounded ?? createRedactor("secrets").redactStringBounded;
  return redactStringBounded === undefined
    ? Effect.die(
        new TypeError("The SDK secrets redactor offers no bounded mode; report values cannot be projected."),
      )
    : Effect.succeed({
        redactor: { redactStringBounded },
        budget: { remaining: reportLimits.aggregateBytes, truncated: false },
      });
};

export const sourceLocation = (source: LanguageSource): SourceLocation =>
  location(
    source.file,
    source.line === undefined || source.column === undefined
      ? undefined
      : { line: source.line, column: source.column },
  );
const text = (projector: Projector, value: string, maxBytes: number = reportLimits.valueBytes) => {
  const redacted = projector.redactor.redactStringBounded(value, maxBytes);
  if (redacted === undefined) {
    projector.budget.truncated = true;
    return undefined;
  }
  const safe = safeText(redacted);
  projector.budget.remaining -= safe.length;
  return safe;
};
/** Redact one authored or evaluated string for the report, or mark it omitted. */
export const textOrMarker = (projector: Projector, value: string): string =>
  text(projector, value) ?? OMITTED;
const json = (projector: Projector, value: MatrixValue, depth = 1): MatrixValue | undefined => {
  if (typeof value === "string") return text(projector, value);
  if (value === null || typeof value !== "object") return value;
  if (depth > reportLimits.valueDepth) {
    projector.budget.truncated = true;
    return undefined;
  }
  const entries = Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as const)
    : Object.entries(value);
  const projected: [string, MatrixValue][] = [];
  for (const [key, item] of entries) {
    const child = json(projector, item, depth + 1);
    const safeKey = text(projector, key);
    if (child === undefined || safeKey === undefined) return undefined;
    projected.push([safeKey, child]);
  }
  return Array.isArray(value) ? projected.map(([, item]) => item) : Object.fromEntries(projected);
};

// Unresolved context paths: at most 16 per field, each within 256 bytes once redacted.
const referenceLimits = { count: 16, valueBytes: 256 } as const;
const projectUnresolved = (projector: Projector, unresolved: Unresolved) => {
  const references: string[] = [];
  for (const path of unresolved.references) {
    if (references.length === referenceLimits.count) {
      projector.budget.truncated = true;
      break;
    }
    const safe = text(projector, path, referenceLimits.valueBytes);
    if (safe !== undefined) references.push(safe);
  }
  return { depends: unresolved.depends, ...(references.length === 0 ? {} : { references }) };
};

const projectLeg = (projector: Projector, leg: LegIntent): PlannedLeg => {
  const matrix: Record<string, MatrixValue> = {};
  const omitted: string[] = [];
  for (const [axis, value] of Object.entries(leg.matrix)) {
    const projected = json(projector, value);
    if (projected === undefined) omitted.push(textOrMarker(projector, axis));
    else matrix[textOrMarker(projector, axis)] = projected;
  }
  return {
    name:
      leg.name.kind === "known"
        ? { status: "known", value: textOrMarker(projector, leg.name.value) }
        : { status: "runtime", ...projectUnresolved(projector, leg.name) },
    matrix,
    ...(omitted.length === 0 ? {} : { omitted }),
    runsOn:
      leg.runner.kind === "known"
        ? {
            status: "known",
            labels: leg.runner.value.labels.map((label) => textOrMarker(projector, label)),
            ...(leg.runner.value.group === undefined
              ? {}
              : { group: textOrMarker(projector, leg.runner.value.group) }),
          }
        : { status: "runtime", ...projectUnresolved(projector, leg.runner) },
    ...(leg.timeoutMinutes.kind === "known" ? { timeoutMinutes: leg.timeoutMinutes.value } : {}),
    ...(leg.continueOnError.kind === "known" ? { continueOnError: leg.continueOnError.value } : {}),
    ...(leg.assumed === undefined ? {} : { assumed: leg.assumed }),
  };
};

export const projectFinding = (finding: Finding): FeatureFinding => ({
  feature: finding.feature,
  scope: finding.scope,
  source: sourceLocation(finding.source),
  assessment: finding.assessment,
  remediation: finding.remediation,
});
export const projectAnalysisFailure = (error: PlanningError | LanguageError): AnalysisDiagnostic => ({
  code: error.code,
  source: sourceLocation(error.source),
  ...(error._tag === "PlanningError" && error.cycle !== undefined
    ? { cycle: error.cycle.map(safeText) }
    : {}),
  remediation: error.remediation,
});

const steps = Effect.fnUntraced(function* (projector: Projector, file: string, job: WorkflowJob) {
  const inspected = projectJob(file, job).steps;
  if (job.type !== "job") return inspected;
  const result: PlannedJob["steps"][number][] = [];
  for (const [index, step] of inspected.entries()) {
    const authored = job.steps[index];
    const uses =
      authored !== undefined && isActionStep(authored) && step.category !== "unresolved-action"
        ? yield* parseActionReference(authored.uses.value, { file }).pipe(
            Effect.match({
              onFailure: () => undefined,
              onSuccess: () => text(projector, authored.uses.value),
            }),
          )
        : undefined;
    result.push({ ...step, ...(uses === undefined ? {} : { uses }) });
  }
  return result;
});

/** Turn one job's private intent into its report row; legs stop when the report budget runs out. */
export const projectJobIntent = Effect.fnUntraced(function* (
  projector: Projector,
  file: string,
  intent: JobIntent,
  findings: readonly Finding[],
) {
  const { job, condition, strategy } = intent;
  const legs: PlannedLeg[] = [];
  const intended = strategy.status === "known" ? strategy.legs : [];
  for (const leg of intended) {
    if (projector.budget.remaining <= 0) {
      projector.budget.truncated = true;
      break;
    }
    legs.push(projectLeg(projector, leg));
  }
  const row: PlannedJob = {
    id: safeText(job.id.value),
    source: tokenLocation(file, job.id),
    kind: job.type === "job" ? "job" : "reusable-workflow",
    needs: (job.needs ?? []).map((need) => safeText(need.value)),
    condition: {
      status: condition.status,
      ...(condition.status === "runtime" ? projectUnresolved(projector, condition) : {}),
      ...(intent.conditionSource === undefined ? {} : { source: sourceLocation(intent.conditionSource) }),
      ...(condition.status === "runtime" || condition.assumed === undefined
        ? {}
        : { assumed: condition.assumed }),
      ...(condition.status === "never" && condition.because !== undefined
        ? {
            because: condition.because
              .slice(0, referenceLimits.count)
              .map(({ job, result }) => ({ job: textOrMarker(projector, job), result })),
          }
        : {}),
    },
    strategy:
      strategy.status === "known"
        ? {
            status: "known",
            failFast: strategy.failFast,
            ...(strategy.maxParallel === undefined ? {} : { maxParallel: strategy.maxParallel }),
            ...(strategy.assumed === undefined ? {} : { assumed: strategy.assumed }),
          }
        : strategy.status === "runtime"
          ? { status: "runtime", ...projectUnresolved(projector, strategy) }
          : { status: strategy.status },
    legCount: intended.length,
    legs,
    steps: yield* steps(projector, file, job),
    findings: findings.filter((finding) => finding.jobId === job.id.value).map(projectFinding),
  };
  return row;
});
