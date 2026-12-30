import type { GitRepositoryError } from "@lando/git/repository-error";
import {
  annotateWorkspaceReceipt,
  failureOutcomeFromCause,
  mapFailureCause,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import {
  EnvironmentValueResolutionError,
  type HostApprovalRequiredError,
  SecretStoreUnavailableError,
  ServiceNotReadyError,
} from "@lando/sdk/errors";
import { WorkspaceReceipt } from "@lando/sdk/schema";
import type { ProviderError, ProviderSelectionError } from "@lando/sdk/services";
import { Cause, Effect, Predicate, Schema } from "effect";
import { normalizeRemovalCause } from "./removal-authority.ts";

export type WorkspaceOwnerError =
  | ProviderError
  | ProviderSelectionError
  | ServiceNotReadyError
  | HostApprovalRequiredError
  | GitRepositoryError;

type NonGitOwnerFailure = Exclude<WorkspaceOwnerError, GitRepositoryError>;

const genericTags = [
  "AppliedStateVersionError",
  "ArtifactBuildError",
  "ArtifactTransferError",
  "HealthcheckTargetUnsupportedError",
  "NoProviderInstalledError",
  "PlanReplanRequiredError",
  "ProviderCapabilityError",
  "ProviderConfigError",
  "ProviderInternalError",
  "ProviderSetupUnsupportedHostError",
  "ProviderUnavailableError",
  "SecretNotFoundError",
  "SecretReferenceInvalidError",
  "SecretsUnavailableError",
  "ServiceCopyError",
  "ServiceExecError",
  "ServiceNotFoundError",
  "ServiceStartError",
  "VolumeOperationError",
] as const satisfies readonly WorkspaceOwnerError["_tag"][];

const providerReason = Schema.Literal("provider-failed");
const approvalReason = Schema.Literal("approval-required");
const readinessReason = ServiceNotReadyError.fields.reason;
const environmentReason = EnvironmentValueResolutionError.fields.reason;
const secretStoreReason = SecretStoreUnavailableError.fields.reason;
const ownerTag = Schema.Literal("owner");
export const RecordedOwnerFailure = Schema.Union([
  Schema.Struct({ tag: ownerTag, owner: Schema.Literals(genericTags), reason: providerReason }),
  Schema.Struct({
    tag: ownerTag,
    owner: Schema.Literal("HostApprovalRequiredError"),
    reason: approvalReason,
  }),
  Schema.Struct({ tag: ownerTag, owner: Schema.Literal("ServiceNotReadyError"), reason: readinessReason }),
  Schema.Struct({
    tag: ownerTag,
    owner: Schema.Literal("EnvironmentValueResolutionError"),
    reason: environmentReason,
  }),
  Schema.Struct({
    tag: ownerTag,
    owner: Schema.Literal("SecretStoreUnavailableError"),
    reason: secretStoreReason,
  }),
]);
type RecordedOwnerFailure = typeof RecordedOwnerFailure.Type;

export const recordOwnerFailure = (error: NonGitOwnerFailure): RecordedOwnerFailure => {
  switch (error._tag) {
    case "EnvironmentValueResolutionError":
      return { tag: "owner", owner: error._tag, reason: error.reason };
    case "SecretStoreUnavailableError":
      return { tag: "owner", owner: error._tag, reason: error.reason };
    case "ServiceNotReadyError":
      return { tag: "owner", owner: error._tag, reason: error.reason };
    case "HostApprovalRequiredError":
      return { tag: "owner", owner: error._tag, reason: "approval-required" };
    default:
      return { tag: "owner", owner: error._tag, reason: "provider-failed" };
  }
};

// A historical verdict has no provider ID, logs or stack from the live diagnostic.
export class ReplayedOwnerFailure extends Schema.Error<ReplayedOwnerFailure>("WorkspaceOwnerReplay")({
  _tag: Schema.Literals([
    ...genericTags,
    "HostApprovalRequiredError",
    "ServiceNotReadyError",
    "EnvironmentValueResolutionError",
    "SecretStoreUnavailableError",
  ]),
  reason: Schema.Union([
    providerReason,
    approvalReason,
    readinessReason,
    environmentReason,
    secretStoreReason,
  ]),
  message: Schema.String,
  remediation: Schema.String,
  context: Schema.optionalKey(Schema.Struct({ receipt: WorkspaceReceipt })),
}) {}

export const primaryWorkspaceFailure = <E>(cause: Cause.Cause<E>): E | undefined => {
  const primary = primaryFailureReason(cause);
  if (primary === undefined) return undefined;
  if (Cause.isFailReason(primary)) return primary.error;
  // The command-result mapper also recognizes a typed failure elected into a defect by a finalizer.
  const mapped = primaryFailureReason(mapFailureCause(cause, (error) => ({ error })));
  return mapped && Cause.isFailReason(mapped) ? mapped.error.error : undefined;
};

export const failWithOwnerReceipt = <E>(cause: Cause.Cause<E>, receipt: WorkspaceReceipt) =>
  Effect.failCause(annotateWorkspaceReceipt(normalizeRemovalCause(cause), receipt));

export const receiptFromOwnerCause = <E>(cause: Cause.Cause<E>): WorkspaceReceipt | undefined =>
  failureOutcomeFromCause(cause).workspaceReceipt;

export const hasTypedReceipt = (
  error: unknown,
): error is { readonly context: { readonly receipt: unknown } } =>
  Predicate.hasProperty(error, "context") &&
  Predicate.hasProperty(error.context, "receipt") &&
  error.context.receipt !== undefined;
