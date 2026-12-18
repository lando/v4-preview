import { primaryIssueFile } from "@lando/landofile/validation";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { LandofileValidationError, ServiceFeatureError } from "@lando/sdk/errors";
import { type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { Schema } from "effect";
import { endpointDeclarationValidationError } from "../services/endpoint-declaration.ts";

const TaggedAppFeatureFailure = Schema.Struct({
  _tag: Schema.NonEmptyString,
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
});

const projectedIssuePath = (
  service: string | undefined,
  path: ReadonlyArray<string | number>,
): ReadonlyArray<string | number> => {
  if (service === undefined) return path;
  if (path[0] === "services" && path[1] === service) return path;
  return ["services", service, ...path];
};

const issuesFromAppFeatureError = (cause: unknown): ReadonlyArray<ValidationIssue> | undefined => {
  if (!(cause instanceof ServiceFeatureError)) return undefined;
  const service = cause.service;
  if (cause.issues !== undefined && cause.issues.length > 0) {
    return cause.issues.map((issue) => ({
      ...issue,
      path: projectedIssuePath(service, issue.path),
      suggestion: issue.suggestion ?? cause.remediation,
    }));
  }
  if (service !== undefined)
    return [validationIssue(["services", service], cause.message, cause.remediation)];
  return undefined;
};

export const appFeatureError = (appRoot: string, cause: unknown): LandofileValidationError => {
  if (cause instanceof LandofileValidationError) return cause;
  const declaration = endpointDeclarationValidationError(appRoot, cause);
  if (declaration !== undefined) return declaration;
  if (cause instanceof Error && Schema.is(TaggedAppFeatureFailure)(cause)) {
    const diagnostic = taggedErrorJson(cause);
    const context: Record<string, string> = { _tag: diagnostic._tag };
    for (const key of ["feature", "service", "reason", "image", "field", "from"] as const) {
      const value = diagnostic[key];
      if (typeof value === "string") context[key] = value;
    }
    const issues = issuesFromAppFeatureError(cause) ?? [
      validationIssue(["appFeatures"], cause.message, cause.remediation),
    ];
    return new LandofileValidationError({
      message: cause.message,
      remediation: cause.remediation,
      file: primaryIssueFile(issues, appRoot),
      cause,
      context,
      issues,
    });
  }
  const message = cause instanceof Error ? cause.message : "Invalid app-feature composition.";
  return new LandofileValidationError({
    message,
    remediation: "Correct the app-feature configuration or remove the failing feature.",
    file: appRoot,
    issues: [validationIssue(["appFeatures"], message)],
  });
};
