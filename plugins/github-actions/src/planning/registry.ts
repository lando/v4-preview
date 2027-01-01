import { isMapping, isString } from "@actions/workflow-parser";
import { isActionStep, isRunStep } from "@actions/workflow-parser/model/type-guards";
import type { TemplateToken } from "@actions/workflow-parser/templates/tokens/index";
import type { LanguageSource } from "../language/errors.ts";
import type { ParsedWorkflowLanguage } from "../language/parse.ts";
import { tokenSource } from "../language/template.ts";
import { type FeatureId, jobLimits, unsupportedFeatures } from "./compatibility.ts";
import { validateJobGraph } from "./graph.ts";
import { classifyCondition, expandJob } from "./job-evaluation.ts";
import { jobMapping } from "./job-fields.ts";

// Register fields together when they must be evaluated in one pass. Static intent and
// scheduling share the evaluators. Only scheduling consumes external output facts.
export const jobRegistry = {
  graph: { fields: ["jobs.needs"], evaluate: validateJobGraph, limits: jobLimits.graph },
  condition: { fields: ["jobs.if"], evaluate: classifyCondition },
  expansion: {
    fields: [
      "strategy.matrix",
      "strategy.max-parallel",
      "strategy.fail-fast",
      "jobs.name",
      "jobs.runs-on",
      "jobs.timeout-minutes",
      "jobs.continue-on-error",
    ],
    evaluate: expandJob,
    limits: jobLimits.expansion,
  },
  outputs: {
    fields: ["jobs.outputs"],
    withinLimits: (outputs: Readonly<Record<string, string>>) => {
      const limits = jobLimits.outputs;
      const entries = Object.entries(outputs);
      if (entries.length > limits.names) return false;
      let total = 0;
      for (const [key, value] of entries) {
        if (key.length > limits.nameLength || typeof value !== "string" || value.length > limits.valueLength)
          return false;
        total += value.length;
      }
      return total <= limits.totalLength;
    },
    evaluate: (outputs: TemplateToken | undefined) =>
      ({
        outputNames:
          outputs !== undefined && isMapping(outputs) ? [...outputs].map((pair) => pair.key.toString()) : [],
        outputResolution: outputs === undefined ? "absent" : "external-job-facts-required",
      }) as const,
  },
} as const;

export type FeatureScope = "workflow" | "job" | "step";
export interface FeatureSubject {
  readonly parsed: ParsedWorkflowLanguage;
  /** Unsupported feature identified from action metadata for a step, when verified metadata was supplied. */
  readonly actionFeature?: (jobId: string, stepIndex: number) => FeatureId | undefined;
}
export interface DetectedFeature {
  readonly scope: FeatureScope;
  readonly source: LanguageSource;
  readonly jobId?: string;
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

type Detector = (subject: FeatureSubject) => readonly DetectedFeature[];
const stepFeature =
  (feature: FeatureId): Detector =>
  (subject) =>
    subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] =>
      job.type !== "job"
        ? []
        : job.steps.flatMap((step, index): DetectedFeature[] =>
            isActionStep(step) && subject.actionFeature?.(job.id.value, index) === feature
              ? [
                  {
                    scope: "step",
                    jobId: job.id.value,
                    source: tokenSource(step.uses, subject.parsed.source.file),
                  },
                ]
              : [],
          ),
    );

const detectors: Record<FeatureId, Detector> = {
  concurrency: (subject) => {
    const token = workflowKey(subject.parsed, "concurrency");
    return [
      ...(token === undefined
        ? []
        : [{ scope: "workflow" as const, source: tokenSource(token, subject.parsed.source.file) }]),
      ...jobKeys("concurrency")(subject),
    ];
  },
  environment: jobKeys("environment"),
  snapshot: jobKeys("snapshot"),
  "oidc-token": (subject) => {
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
  "reusable-workflow": (subject) => [
    ...subject.parsed.workflow.jobs.flatMap((job): DetectedFeature[] =>
      job.type === "reusableWorkflowJob"
        ? [{ scope: "job", jobId: job.id.value, source: tokenSource(job.ref, subject.parsed.source.file) }]
        : [],
    ),
    ...stepFeature("reusable-workflow")(subject),
  ],
  "composite-action": stepFeature("composite-action"),
  "step-kind": (subject) =>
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
};

export const featureRegistry = unsupportedFeatures.map((entry) => ({
  ...entry,
  detect: detectors[entry.feature],
}));
export type Finding = DetectedFeature & (typeof unsupportedFeatures)[number];

export const detectFeatures = (subject: FeatureSubject): readonly Finding[] =>
  featureRegistry.flatMap(({ detect, ...entry }) => detect(subject).map((found) => ({ ...found, ...entry })));
