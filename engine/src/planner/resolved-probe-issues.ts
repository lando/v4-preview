import type { LandofileProvenance } from "@lando/landofile/provenance";
import { probeTargetIsBlocked } from "@lando/landofile/validation";
import {
  ComposeDurationSecondsField,
  ConfigLintRule,
  type ServiceConfig,
  ServiceName,
  type ValidationIssuePath,
  authoredProbeTargetError,
  nativeHealthcheckDurationNs,
} from "@lando/sdk/schema";
import { numberText } from "@lando/sdk/yaml";
import { Result, Schema } from "effect";
import { hostReadinessShellIssues } from "./host-shell-issues.ts";
import type { PlannerIssue } from "./resolved-validation.ts";

type Healthcheck = Exclude<ServiceConfig["healthcheck"], false | undefined>;

// Any authored Lando field makes every Lando timing field win over Compose `interval`,
// `timeout`, and `start_period` (the healthcheck input decoder's precedence).
const LANDO_FIELDS = [
  "kind",
  "command",
  "url",
  "port",
  "intervalSeconds",
  "timeoutSeconds",
  "startPeriodSeconds",
  "startIntervalSeconds",
] as const;
const TIMING_FIELDS = [
  { value: "intervalSeconds", compose: "interval" },
  { value: "timeoutSeconds", compose: "timeout" },
  { value: "startPeriodSeconds", compose: "start_period" },
] as const;

const authoredKeys = (provenance: LandofileProvenance | undefined, path: ValidationIssuePath) => {
  let origins = provenance?.origins;
  for (const key of path) origins = origins?.children.get(key);
  if (origins === undefined) return undefined;
  return new Set([...origins.children].flatMap(([key, child]) => (child.deleted ? [] : [key])));
};

/**
 * Native healthcheck durations a container engine cannot take, reported at the field the author
 * wrote. A disabled probe lowers only its start interval, which native lowering reads from
 * Compose `start_interval` first and Lando `startIntervalSeconds` second.
 */
const healthcheckDurationIssues = (input: {
  readonly service: string;
  readonly healthcheck: Healthcheck;
  readonly provenance: LandofileProvenance | undefined;
  readonly isBlocked: (path: ValidationIssuePath) => boolean;
}): PlannerIssue[] => {
  const { healthcheck } = input;
  const probePath = ["services", input.service, "healthcheck"];
  const keys = authoredKeys(input.provenance, probePath);
  const landoWins = keys === undefined || LANDO_FIELDS.some((field) => keys.has(field));
  const durations: { readonly field: string; readonly seconds: number }[] = [];
  if (healthcheck.kind !== "none")
    for (const { value, compose } of TIMING_FIELDS) {
      const seconds = healthcheck[value];
      if (seconds !== undefined) durations.push({ field: landoWins ? value : compose, seconds });
    }
  if (healthcheck.start_interval !== undefined) {
    const seconds = Schema.decodeUnknownResult(ComposeDurationSecondsField)(healthcheck.start_interval);
    if (Result.isSuccess(seconds)) durations.push({ field: "start_interval", seconds: seconds.success });
  } else if (healthcheck.startIntervalSeconds !== undefined)
    durations.push({ field: "startIntervalSeconds", seconds: healthcheck.startIntervalSeconds });

  return durations.flatMap(({ field, seconds }): PlannerIssue[] => {
    const path = [...probePath, field];
    const lowered = nativeHealthcheckDurationNs(seconds);
    if (Result.isSuccess(lowered) || input.isBlocked(path)) return [];
    const subject = `Service ${input.service} healthcheck ${field} of ${numberText(seconds)} seconds`;
    const issue = {
      path,
      rule: ConfigLintRule.LandofileHealthcheck,
      reason: "duration-out-of-range",
    } as const;
    switch (lowered.failure) {
      case "below-minimum":
        return [
          {
            ...issue,
            message: `${subject} is below the 1 ms a container engine accepts for a native healthcheck.`,
            suggestion:
              "Use at least 1 ms (`1ms`, or 0.001 in seconds). Container engines count native healthcheck timing in whole nanoseconds and refuse a shorter positive duration.",
          },
        ];
      case "out-of-range":
        return [
          {
            ...issue,
            message: `${subject} is past the nanosecond range a container engine accepts for a native healthcheck.`,
            suggestion: "Use a duration from 1 ms to 104 days.",
          },
        ];
      default:
        return lowered.failure satisfies never;
    }
  });
};

/** Authored probe findings once expressions resolve; a blocked probe field drops findings at the probe and below. */
export const resolvedProbeIssues = (input: {
  readonly service: string;
  readonly config: ServiceConfig;
  readonly provenance: LandofileProvenance | undefined;
  readonly scope: {
    readonly hasDeferredSites: boolean;
    readonly isBlocked: (path: ValidationIssuePath) => boolean;
    readonly isLoadBlocked: (path: ValidationIssuePath) => boolean;
  };
}): PlannerIssue[] => {
  const { service: name, scope } = input;
  const issues: PlannerIssue[] = [];
  for (const role of ["healthcheck", "readiness"] as const) {
    const probe = input.config[role];
    if (probe === undefined || probe === false) continue;
    const probePath: ValidationIssuePath = ["services", name, role];
    if (scope.isLoadBlocked(probePath)) continue;
    const invalid =
      scope.hasDeferredSites && probeTargetIsBlocked(probePath, scope.isBlocked)
        ? undefined
        : authoredProbeTargetError(probe, ServiceName.make(name), role);
    if (invalid !== undefined)
      issues.push({
        path: probePath,
        rule:
          role === "healthcheck"
            ? ConfigLintRule.HealthcheckExecutionTarget
            : ConfigLintRule.ReadinessExecutionTarget,
        message: invalid.message,
        suggestion: invalid.remediation,
      });
    if (role === "healthcheck")
      issues.push(
        ...healthcheckDurationIssues({
          service: name,
          healthcheck: probe,
          provenance: input.provenance,
          isBlocked: scope.isBlocked,
        }),
      );
    if (
      role === "readiness" &&
      probe.target === "host" &&
      typeof probe.command === "string" &&
      (!scope.hasDeferredSites ||
        (!scope.isBlocked([...probePath, "target"]) && !scope.isBlocked([...probePath, "kind"])))
    )
      issues.push(...hostReadinessShellIssues(input.provenance, name, probe.command, scope.isBlocked));
  }
  return issues;
};
