import { isMapping, isString } from "@actions/workflow-parser";
import { isActionStep, isRunStep } from "@actions/workflow-parser/model/type-guards";
import type { TemplateToken } from "@actions/workflow-parser/templates/tokens/index";
import type { LanguageSource } from "../language/errors.ts";
import type { ParsedWorkflowLanguage } from "../language/parse.ts";
import { tokenSource } from "../language/template.ts";
import type { PlanningError } from "./errors.ts";
import { jobMapping } from "./job-fields.ts";

export type FeatureScope = "workflow" | "job" | "step";
export interface FeatureSubject {
  readonly parsed: ParsedWorkflowLanguage;
  /** Resolved action metadata kind for a step, when verified metadata was supplied. */
  readonly actionKind?: (jobId: string, stepIndex: number) => string | undefined;
}
export interface DetectedFeature {
  readonly scope: FeatureScope;
  readonly source: LanguageSource;
  readonly jobId?: string;
}
interface FeatureEntry {
  readonly feature: string;
  readonly assessment: "unsupported";
  readonly remediation: string;
  readonly refusal: PlanningError["code"];
  readonly detect: (subject: FeatureSubject) => readonly DetectedFeature[];
}

const rawJob = (parsed: ParsedWorkflowLanguage, id: string) => jobMapping(parsed.token, id);
const workflowKey = (parsed: ParsedWorkflowLanguage, key: string): TemplateToken | undefined =>
  isMapping(parsed.token) ? parsed.token.find(key) : undefined;
const jobKeys = (key: string) => (subject: FeatureSubject) =>
  subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] => {
    const token = rawJob(subject.parsed, job.id.value)?.find(key);
    return token === undefined
      ? []
      : [{ scope: "job", jobId: job.id.value, source: tokenSource(token, subject.parsed.source.file) }];
  });
// `write-all` grants `id-token: write`; any other explicit id-token grant except `none` requests a token.
const oidcToken = (token: TemplateToken | undefined): TemplateToken | undefined => {
  if (token === undefined) return undefined;
  if (isString(token)) return token.value === "write-all" ? token : undefined;
  const idToken = isMapping(token) ? token.find("id-token") : undefined;
  return idToken !== undefined && (!isString(idToken) || idToken.value !== "none") ? idToken : undefined;
};
/** The one table of workflow features local planning and execution do not model. */
export const featureRegistry = [
  {
    feature: "concurrency",
    assessment: "unsupported",
    refusal: "unsupported-concurrency",
    remediation: "Local planning does not model concurrency groups or cancellation of in-progress runs.",
    detect: (subject) => {
      const token = workflowKey(subject.parsed, "concurrency");
      return [
        ...(token === undefined
          ? []
          : [{ scope: "workflow" as const, source: tokenSource(token, subject.parsed.source.file) }]),
        ...jobKeys("concurrency")(subject),
      ];
    },
  },
  {
    feature: "environment",
    assessment: "unsupported",
    refusal: "unsupported-environment",
    remediation:
      "Local planning does not model deployment environments, their protection rules, or approvals.",
    detect: jobKeys("environment"),
  },
  {
    feature: "snapshot",
    assessment: "unsupported",
    refusal: "unsupported-snapshot",
    remediation: "Local planning does not model custom runner image snapshots.",
    detect: jobKeys("snapshot"),
  },
  {
    feature: "oidc-token",
    assessment: "unsupported",
    refusal: "unsupported-oidc",
    remediation: "This permission grants an OpenID Connect token, which only GitHub can issue.",
    detect: (subject) => {
      const file = subject.parsed.source.file;
      const workflow = oidcToken(workflowKey(subject.parsed, "permissions"));
      return [
        ...(workflow === undefined
          ? []
          : [{ scope: "workflow" as const, source: tokenSource(workflow, file) }]),
        ...subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] => {
          const token = oidcToken(rawJob(subject.parsed, job.id.value)?.find("permissions"));
          return token === undefined
            ? []
            : [{ scope: "job", jobId: job.id.value, source: tokenSource(token, file) }];
        }),
      ];
    },
  },
  {
    feature: "reusable-workflow",
    assessment: "unsupported",
    refusal: "unsupported-reusable-workflow",
    remediation:
      "Local planning does not fetch or expand reusable workflows; this job's own jobs are not shown.",
    detect: (subject) =>
      subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] =>
        job.type === "reusableWorkflowJob"
          ? [{ scope: "job", jobId: job.id.value, source: tokenSource(job.ref, subject.parsed.source.file) }]
          : [],
      ),
  },
  {
    feature: "composite-action",
    assessment: "unsupported",
    refusal: "unsupported-composite-expansion",
    remediation: "Local execution does not expand composite actions.",
    detect: (subject) =>
      subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] =>
        job.type !== "job"
          ? []
          : job.steps.flatMap((step, index): DetectedFeature[] =>
              isActionStep(step) && subject.actionKind?.(job.id.value, index) === "composite"
                ? [
                    {
                      scope: "step",
                      jobId: job.id.value,
                      source: tokenSource(step.uses, subject.parsed.source.file),
                    },
                  ]
                : [],
            ),
      ),
  },
  {
    feature: "step-kind",
    assessment: "unsupported",
    refusal: "unsupported-step-kind",
    remediation: "Only `run` and `uses` steps are modeled locally.",
    detect: (subject) =>
      subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] =>
        job.type !== "job"
          ? []
          : job.steps.flatMap((step): DetectedFeature[] =>
              isRunStep(step) || isActionStep(step)
                ? []
                : [
                    {
                      scope: "step",
                      jobId: job.id.value,
                      source: tokenSource(job.id, subject.parsed.source.file),
                    },
                  ],
            ),
      ),
  },
] as const satisfies readonly FeatureEntry[];
export type FeatureId = (typeof featureRegistry)[number]["feature"];
export interface Finding extends DetectedFeature {
  readonly feature: FeatureId;
  readonly refusal: PlanningError["code"];
  readonly remediation: string;
}

export const detectFeatures = (subject: FeatureSubject): readonly Finding[] =>
  featureRegistry.flatMap((entry) =>
    entry.detect(subject).map((found) => ({
      ...found,
      feature: entry.feature,
      refusal: entry.refusal,
      remediation: entry.remediation,
    })),
  );
