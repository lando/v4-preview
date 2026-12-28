/** Update operation error contracts. */

import type { PathEnvironmentError } from "@lando/paths/executable";
import type {
  BunSelfReentryError,
  ConfigError,
  FileIoError,
  LandoCommandError,
  NotImplementedError,
  PluginManifestError,
  PluginOperationError,
  PluginPackageOperationError,
  PluginTrustRequiredError,
  ProcessExecError,
  ProcessTimeoutError,
} from "@lando/sdk/errors";
import { UpdateChannel as UpdateChannelSchema } from "@lando/sdk/schema";
import type { InteractionError } from "@lando/sdk/services";
import { Schema } from "effect";
import type { InstallOwnershipError } from "../install/owned-executable.ts";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));

export const CoreUpdateFailureSchema = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
  remediation: Remediation,
});

export class UpdateNetworkError extends Schema.TaggedError<UpdateNetworkError>()("UpdateNetworkError", {
  message: Schema.String,
  url: Schema.optionalKey(Schema.String),
  remediation: Remediation,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class UpdateSignatureVerificationError extends Schema.TaggedError<UpdateSignatureVerificationError>()(
  "UpdateSignatureVerificationError",
  {
    message: Schema.String,
    manifestUrl: Schema.String,
    signatureUrl: Schema.String,
    remediation: Remediation,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

export class UpdateMinimumVersionError extends Schema.TaggedError<UpdateMinimumVersionError>()(
  "UpdateMinimumVersionError",
  {
    message: Schema.String,
    currentVersion: Schema.String,
    minimumVersion: Schema.String,
    remediation: Remediation,
  },
) {}

export class UpdateDowngradeError extends Schema.TaggedError<UpdateDowngradeError>()("UpdateDowngradeError", {
  message: Schema.String,
  currentVersion: Schema.String,
  manifestVersion: Schema.String,
  remediation: Remediation,
}) {}

export class UpdateManifestReplayError extends Schema.TaggedError<UpdateManifestReplayError>()(
  "UpdateManifestReplayError",
  {
    message: Schema.String,
    channel: UpdateChannelSchema,
    cachedVersion: Schema.String,
    manifestVersion: Schema.String,
    remediation: Remediation,
  },
) {}

export class UpdateChecksumSignatureVerificationError extends Schema.TaggedError<UpdateChecksumSignatureVerificationError>()(
  "UpdateChecksumSignatureVerificationError",
  {
    message: Schema.String,
    checksumsUrl: Schema.String,
    signatureUrl: Schema.String,
    remediation: Remediation,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

export class UpdateChecksumVerificationError extends Schema.TaggedError<UpdateChecksumVerificationError>()(
  "UpdateChecksumVerificationError",
  {
    message: Schema.String,
    artifact: Schema.String,
    expected: Schema.optionalKey(Schema.String),
    actual: Schema.optionalKey(Schema.String),
    remediation: Remediation,
  },
) {}

export class UpdateLaunchProbeError extends Schema.TaggedError<UpdateLaunchProbeError>()(
  "UpdateLaunchProbeError",
  {
    message: Schema.String,
    platform: Schema.String,
    attemptedVersion: Schema.String,
    probeCommand: Schema.String,
    outputSummary: Schema.String,
    exitCode: Schema.Number,
    rollbackFailure: Schema.optionalKey(Schema.String),
    remediation: Remediation,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

export class UpdatePermissionError extends Schema.TaggedError<UpdatePermissionError>()(
  "UpdatePermissionError",
  {
    message: Schema.String,
    path: Schema.optionalKey(Schema.String),
    remediation: Remediation,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

export type UpdateError =
  | BunSelfReentryError
  | ConfigError
  | FileIoError
  | InteractionError
  | NotImplementedError
  | PluginManifestError
  | PluginOperationError
  | PluginPackageOperationError
  | PluginTrustRequiredError
  | ProcessExecError
  | ProcessTimeoutError
  | InstallOwnershipError
  | PathEnvironmentError
  | LandoCommandError
  | UpdateNetworkError
  | UpdateSignatureVerificationError
  | UpdateMinimumVersionError
  | UpdateDowngradeError
  | UpdateManifestReplayError
  | UpdateChecksumSignatureVerificationError
  | UpdateChecksumVerificationError
  | UpdateLaunchProbeError
  | UpdatePermissionError;
