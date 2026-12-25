import { attributeEffectiveLintIssue, attributeLintIssue } from "@lando/landofile/lint";
import { getExactLandofileValueSource } from "@lando/landofile/validation";
import { ConfigLintRule, type ConfigLintViolation, type ValidationIssue } from "@lando/sdk/schema";
import type { AppPlannerError } from "@lando/sdk/services";
import { Match } from "effect";
import type { ResolvedLandofile } from "./event-set.ts";
import { configExpressionIssuePath } from "./landofile-scopes.ts";
import { capabilityPath } from "./lint-capabilities.ts";

export const planningLintFindings = (
  resolution: ResolvedLandofile,
  error: AppPlannerError,
): readonly ConfigLintViolation[] => {
  const landofile = resolution.landofile;
  const finding = (issue: ValidationIssue & { readonly rule: ConfigLintViolation["rule"] }) => [
    attributeEffectiveLintIssue(landofile, issue, resolution.provenance),
  ];
  const details = { message: error.message, suggestion: error.remediation };
  const locatedFinding = (issue: ValidationIssue & { readonly rule: ConfigLintViolation["rule"] }) =>
    attributeLintIssue(issue, "effective", resolution.provenance?.documents ?? []);
  return Match.value(error).pipe(
    Match.tag("HostApprovalRequiredError", () =>
      finding({ ...details, rule: ConfigLintRule.LandofileHostAccess, path: [] }),
    ),
    Match.tag("AppDataIdentityError", () =>
      finding({ ...details, rule: ConfigLintRule.LandofileValidation, path: [] }),
    ),
    Match.tag("LandofileValidationError", (failure) =>
      failure.issues.length === 0
        ? [locatedFinding({ ...details, rule: ConfigLintRule.LandofileValidation, path: [] })]
        : failure.issues.map((issue) =>
            locatedFinding({ ...issue, rule: issue.rule ?? ConfigLintRule.LandofileValidation }),
          ),
    ),
    Match.tag("HealthcheckTargetUnsupportedError", (failure) => {
      const role = failure.probeRole ?? "healthcheck";
      return finding({
        ...details,
        rule:
          role === "healthcheck" ? ConfigLintRule.LandofileHealthcheck : ConfigLintRule.LandofileReadiness,
        path: ["services", failure.service, role],
      });
    }),
    Match.tag("FileSyncSelectionError", () =>
      finding({ ...details, rule: ConfigLintRule.LandofileCapability, path: [] }),
    ),
    Match.tag("RouteInputError", (failure) => {
      const source =
        failure.path.length === 0
          ? undefined
          : getExactLandofileValueSource(resolution.provenance, failure.path);
      return [
        locatedFinding({
          ...details,
          rule: ConfigLintRule.LandofileRoute,
          path: failure.path,
          ...(source !== undefined && source.file === failure.file ? { source } : {}),
        }),
      ];
    }),
    Match.tag("RouteProviderMismatchError", () =>
      finding({ ...details, rule: ConfigLintRule.LandofileRoute, path: ["provider"] }),
    ),
    Match.tag("CapabilityError", (failure) =>
      finding({
        ...details,
        rule: ConfigLintRule.LandofileCapability,
        path: capabilityPath(failure, resolution),
      }),
    ),
    Match.tag("NotImplementedError", () =>
      finding({ ...details, rule: ConfigLintRule.LandofileValidation, path: [] }),
    ),
    Match.tag("PublicationUnsupportedError", (failure) =>
      finding({
        ...details,
        rule: ConfigLintRule.LandofileCapability,
        path: ["services", failure.service, "endpoints"],
      }),
    ),
    Match.tag("DataTreeOwnershipCapabilityError", (failure) =>
      finding({
        ...details,
        rule: ConfigLintRule.LandofileCapability,
        path: failure.path,
      }),
    ),
    Match.tag("ConfigExpressionError", (failure) => [
      locatedFinding({
        ...details,
        rule: ConfigLintRule.LandofileExpression,
        path: configExpressionIssuePath(failure),
        ...(failure.source === undefined ? {} : { source: failure.source }),
      }),
    ]),
    Match.exhaustive,
  );
};
