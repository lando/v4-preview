import { Schema } from "effect";

import { AbsolutePath } from "../schema/primitives.ts";
import { ValidationIssue } from "../schema/validation-issue.ts";
import { FetchFailureReason } from "./fetch-failure-reason.ts";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));

export class TemplateConsentRequiredError extends Schema.TaggedError<TemplateConsentRequiredError>()(
  "TemplateConsentRequiredError",
  {
    message: Schema.String,
    reason: Schema.String,
    trustReasons: Schema.Array(Schema.String),
    remediation: Remediation,
  },
) {}

export class TemplateSourceError extends Schema.TaggedError<TemplateSourceError>()("TemplateSourceError", {
  message: Schema.String,
  remediation: Remediation,
  kind: Schema.Literals([
    "invalid-locator",
    "unknown-template",
    "plugin-template-unavailable",
    "read",
    "missing-executable",
    "not-found",
    "version-not-found",
    "auth",
    "fetch-failed",
    "integrity-mismatch",
    "offline-miss",
    "cache",
    "index-config",
    "index-url",
    "index-unavailable",
    "index-response",
    "index-size",
    "index-encoding",
    "index-invalid-name",
    "index-missing",
    "index-mismatch",
  ]),
  reason: Schema.optionalKey(
    FetchFailureReason.annotate({
      description: "Why the reviewed template index could not be fetched; absent for other failures.",
    }),
  ),
}) {}

export class TemplateConflictError extends Schema.TaggedError<TemplateConflictError>()(
  "TemplateConflictError",
  { message: Schema.String, remediation: Remediation, path: Schema.String },
) {}

export class TemplateTargetError extends Schema.TaggedError<TemplateTargetError>()("TemplateTargetError", {
  destination: Schema.optionalKey(Schema.String),
  message: Schema.String,
  remediation: Remediation,
}) {}

export class TemplateManifestError extends Schema.TaggedError<TemplateManifestError>()(
  "TemplateManifestError",
  {
    message: Schema.String,
    issues: Schema.Array(ValidationIssue),
    remediation: Remediation,
  },
) {}

export class TemplatePolicyError extends Schema.TaggedError<TemplatePolicyError>()("TemplatePolicyError", {
  message: Schema.String,
  remediation: Remediation,
  hostExposures: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

export class TemplateRequirementError extends Schema.TaggedError<TemplateRequirementError>()(
  "TemplateRequirementError",
  {
    message: Schema.String,
    remediation: Remediation,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

export class TemplateRunStateError extends Schema.TaggedError<TemplateRunStateError>()(
  "TemplateRunStateError",
  { destination: AbsolutePath, message: Schema.String, remediation: Remediation },
) {}
