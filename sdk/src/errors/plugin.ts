import { Schema } from "effect";

import { BootstrapLevel } from "../schema/primitives.ts";
import { ValidationIssue } from "../schema/validation-issue.ts";

export class PluginLoadError extends Schema.TaggedError<PluginLoadError>()("PluginLoadError", {
  message: Schema.String,
  pluginName: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

export class PluginManifestError extends Schema.TaggedError<PluginManifestError>()("PluginManifestError", {
  message: Schema.String,
  pluginName: Schema.optional(Schema.String),
  issues: Schema.Array(ValidationIssue),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

export class SubscriberLevelMismatchError extends Schema.TaggedError<SubscriberLevelMismatchError>()(
  "SubscriberLevelMismatchError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    pluginName: Schema.String,
    subscriberId: Schema.String,
    selectedEvent: Schema.String,
    declaredLevel: BootstrapLevel,
    eventLevel: Schema.Literals(["minimal", "plugins", "commands", "tooling", "provider", "app"]),
  },
) {}

export class PluginDescriptorMismatchError extends Schema.TaggedError<PluginDescriptorMismatchError>()(
  "PluginDescriptorMismatchError",
  {
    pluginName: Schema.String,
    kind: Schema.String,
    declared: Schema.Array(Schema.String),
    provided: Schema.Array(Schema.String),
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** A plugin install needs trust to run as host code, and the user did not grant it. */
export class PluginTrustRequiredError extends Schema.TaggedError<PluginTrustRequiredError>()(
  "PluginTrustRequiredError",
  {
    message: Schema.String,
    plugin: Schema.String,
    reason: Schema.Literals(["declined", "non-interactive"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** A plugin install, update, link, unlink, or remove refusal with a machine-readable reason. */
export class PluginOperationError extends Schema.TaggedError<PluginOperationError>()("PluginOperationError", {
  message: Schema.String,
  commandId: Schema.String,
  pluginName: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "unsafe-destination",
    "version-exists",
    "manifest-changed",
    "linked-conflict",
    "update-stale",
    "trust-revoked",
    "git-approval-required",
    "referenced-by-app",
    "lock",
    "io",
  ]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/** Linking a local plugin checkout would overwrite an existing installed plugin entry. */
export class PluginLinkConflictError extends Schema.TaggedError<PluginLinkConflictError>()(
  "PluginLinkConflictError",
  {
    message: Schema.String,
    commandId: Schema.Literal("meta:plugin:link"),
    pluginName: Schema.String,
    existingPath: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** Unlinking was requested for a plugin that is not linked from a local checkout. */
export class PluginUnlinkNotLinkedError extends Schema.TaggedError<PluginUnlinkNotLinkedError>()(
  "PluginUnlinkNotLinkedError",
  {
    message: Schema.String,
    commandId: Schema.Literal("meta:plugin:unlink"),
    pluginName: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export const CertificateAuthorityCandidate = Schema.Struct({
  id: Schema.String,
  pluginName: Schema.String,
  source: Schema.String,
});

export class NoCertificateAuthorityError extends Schema.TaggedError<NoCertificateAuthorityError>()(
  "NoCertificateAuthorityError",
  {
    message: Schema.String,
    candidates: Schema.Array(CertificateAuthorityCandidate),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class AmbiguousCertificateAuthoritiesError extends Schema.TaggedError<AmbiguousCertificateAuthoritiesError>()(
  "AmbiguousCertificateAuthoritiesError",
  {
    message: Schema.String,
    candidates: Schema.Array(CertificateAuthorityCandidate),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}
