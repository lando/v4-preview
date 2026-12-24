import { mapDefectCause, mapFailureCause } from "@lando/sdk/command-result";
import {
  AppliedStateVersionError,
  ArtifactBuildError,
  ArtifactTransferError,
  EnvironmentValueResolutionError,
  HealthcheckTargetUnsupportedError,
  PlanReplanRequiredError,
  ProviderCapabilityError,
  ProviderConfigError,
  ProviderInternalError,
  ProviderSetupUnsupportedHostError,
  ProviderUnavailableError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  SecretsUnavailableError,
  ServiceCopyError,
  ServiceExecError,
  ServiceNotFoundError,
  ServiceStartError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { ProviderError } from "@lando/sdk/services";
import { Array as Arr, type Cause, Schema } from "effect";

import { redactProviderDetails } from "./provider-details.ts";

export const isProviderError = Schema.is(
  Schema.Union([
    SecretNotFoundError,
    SecretReferenceInvalidError,
    SecretStoreUnavailableError,
    SecretsUnavailableError,
    EnvironmentValueResolutionError,
    PlanReplanRequiredError,
    ProviderUnavailableError,
    AppliedStateVersionError,
    ProviderCapabilityError,
    ProviderConfigError,
    ProviderInternalError,
    ArtifactBuildError,
    HealthcheckTargetUnsupportedError,
    ServiceExecError,
    ServiceNotFoundError,
    ServiceStartError,
    VolumeOperationError,
    ServiceCopyError,
    ArtifactTransferError,
    ProviderSetupUnsupportedHostError,
  ]),
);

interface ReconstructionOptions {
  readonly cause?: "keep" | "omit";
}

const baseFields = (
  error: Pick<
    ProviderUnavailableError,
    "providerId" | "operation" | "message" | "details" | "remediation" | "cause"
  >,
  redactor: Redactor,
  options: ReconstructionOptions,
) => ({
  providerId: redactor.redactString(error.providerId),
  operation: redactor.redactString(error.operation),
  message: redactor.redactString(error.message),
  ...(error.details === undefined ? {} : { details: redactProviderDetails(error.details, redactor) }),
  remediation: redactor.redactString(error.remediation),
  ...(options.cause === "omit" || error.cause === undefined ? {} : { cause: error.cause }),
});

const setupFields = (
  error: Pick<ProviderSetupUnsupportedHostError, "providerId" | "message" | "remediation">,
  redactor: Redactor,
) => ({
  providerId: ProviderId.make(redactor.redactString(error.providerId)),
  message: redactor.redactString(error.message),
  remediation: redactor.redactString(error.remediation),
});

// Preserve narrow error channels when redacting individual canonical classes.
export function redactProviderError<E extends ProviderError>(
  error: E,
  redactor: Redactor,
  options?: ReconstructionOptions,
): E;
export function redactProviderError(
  error: ProviderError,
  redactor: Redactor,
  options: ReconstructionOptions = {},
): ProviderError {
  // Reconstruct, never clone: TaggedError serialization retains its constructor arguments.
  switch (error._tag) {
    case "SecretNotFoundError":
      return new SecretNotFoundError({
        message: redactor.redactString(error.message),
        secret: redactor.redactString(error.secret),
        remediation: redactor.redactString(error.remediation),
      });
    case "SecretReferenceInvalidError":
      return new SecretReferenceInvalidError({
        message: redactor.redactString(error.message),
        reference: redactor.redactString(error.reference),
        remediation: redactor.redactString(error.remediation),
      });
    case "SecretStoreUnavailableError":
      return new SecretStoreUnavailableError({
        reason: error.reason,
        message: redactor.redactString(error.message),
        storeId: redactor.redactString(error.storeId),
        remediation: redactor.redactString(error.remediation),
      });
    case "SecretsUnavailableError":
      return new SecretsUnavailableError({
        message: redactor.redactString(error.message),
        failures: Arr.map(error.failures, (failure) => ({
          _tag: failure._tag,
          message: redactor.redactString(failure.message),
          remediation: redactor.redactString(failure.remediation),
          services: Arr.map(failure.services, redactor.redactString),
          ...(failure.secret === undefined ? {} : { secret: redactor.redactString(failure.secret) }),
          ...(failure.reference === undefined ? {} : { reference: redactor.redactString(failure.reference) }),
          ...(failure.storeId === undefined ? {} : { storeId: redactor.redactString(failure.storeId) }),
          ...(failure.reason === undefined ? {} : { reason: failure.reason }),
        })),
        remediation: redactor.redactString(error.remediation),
      });
    case "EnvironmentValueResolutionError":
      return new EnvironmentValueResolutionError({
        reason: error.reason,
        message: redactor.redactString(error.message),
        ...(error.variable === undefined ? {} : { variable: redactor.redactString(error.variable) }),
        ...(error.reference === undefined ? {} : { reference: redactor.redactString(error.reference) }),
        remediation: redactor.redactString(error.remediation),
      });
    case "PlanReplanRequiredError":
      return new PlanReplanRequiredError({
        providerId: redactor.redactString(error.providerId),
        operation: redactor.redactString(error.operation),
        ...(error.valueModel === undefined ? {} : { valueModel: error.valueModel }),
        ...(options.cause === "omit" || error.cause === undefined ? {} : { cause: error.cause }),
        message: redactor.redactString(error.message),
        app: redactor.redactString(error.app),
        remediation: redactor.redactString(error.remediation),
      });
    case "ProviderUnavailableError":
      return new ProviderUnavailableError(baseFields(error, redactor, options));
    case "AppliedStateVersionError":
      return new AppliedStateVersionError({
        ...baseFields(error, redactor, options),
        path: redactor.redactString(error.path),
        storedVersion: error.storedVersion,
        supportedVersion: error.supportedVersion,
        ...(error.writtenBy === undefined ? {} : { writtenBy: redactor.redactString(error.writtenBy) }),
        scope: error.scope,
        ...(error.appId === undefined ? {} : { appId: redactor.redactString(error.appId) }),
      });
    case "ProviderCapabilityError":
      return new ProviderCapabilityError({
        ...baseFields(error, redactor, options),
        capability: redactor.redactString(error.capability),
        requiredValue: redactProviderDetails(error.requiredValue, redactor),
        ...(error.actualValue === undefined
          ? {}
          : { actualValue: redactProviderDetails(error.actualValue, redactor) }),
      });
    case "ProviderConfigError":
      return new ProviderConfigError(baseFields(error, redactor, options));
    case "ProviderInternalError":
      return new ProviderInternalError(baseFields(error, redactor, options));
    case "ArtifactBuildError":
      return new ArtifactBuildError({
        ...baseFields(error, redactor, options),
        ...(error.service === undefined ? {} : { service: redactor.redactString(error.service) }),
        ...(error.transcriptPath === undefined
          ? {}
          : { transcriptPath: AbsolutePath.make(redactor.redactString(error.transcriptPath)) }),
        ...(error.outputTail === undefined ? {} : { outputTail: redactor.redactString(error.outputTail) }),
      });
    case "HealthcheckTargetUnsupportedError":
      return new HealthcheckTargetUnsupportedError({
        message: redactor.redactString(error.message),
        service: redactor.redactString(error.service),
        target: error.target,
        probeRole: error.probeRole,
        remediation: redactor.redactString(error.remediation),
      });
    case "ServiceExecError":
      return new ServiceExecError({
        ...baseFields(error, redactor, options),
        service: redactor.redactString(error.service),
      });
    case "ServiceNotFoundError":
      return new ServiceNotFoundError({
        ...baseFields(error, redactor, options),
        service: redactor.redactString(error.service),
      });
    case "ServiceStartError":
      return new ServiceStartError({
        ...baseFields(error, redactor, options),
        service: redactor.redactString(error.service),
        ...(error.publishRefusal === undefined ? {} : { publishRefusal: error.publishRefusal }),
        ...(error.dataVersion === undefined
          ? {}
          : {
              dataVersion: {
                direction: error.dataVersion.direction,
                evidence: error.dataVersion.evidence,
                ...(error.dataVersion.dataVersion === undefined
                  ? {}
                  : { dataVersion: redactor.redactString(error.dataVersion.dataVersion) }),
                ...(error.dataVersion.imageVersion === undefined
                  ? {}
                  : { imageVersion: redactor.redactString(error.dataVersion.imageVersion) }),
              },
            }),
        ...(error.logTail === undefined
          ? {}
          : {
              logTail: {
                service: redactor.redactString(error.logTail.service),
                lines: error.logTail.lines.map(redactor.redactString),
                truncated: error.logTail.truncated,
                ...(error.logTail.exitCode === undefined ? {} : { exitCode: error.logTail.exitCode }),
                ...(error.logTail.timedOut === undefined ? {} : { timedOut: error.logTail.timedOut }),
              },
            }),
        ...(error.listener === undefined
          ? {}
          : {
              listener: {
                service: redactor.redactString(error.listener.service),
                port: error.listener.port,
                transport: error.listener.transport,
                basis: error.listener.basis,
                state: error.listener.state,
                listening: error.listener.listening.map((binding) => ({
                  address: redactor.redactString(binding.address),
                  port: binding.port,
                })),
              },
            }),
      });
    case "VolumeOperationError":
      return new VolumeOperationError({
        ...baseFields(error, redactor, options),
        ...(error.store === undefined ? {} : { store: redactor.redactString(error.store) }),
        ...(error.inUseBy === undefined
          ? {}
          : { inUseBy: error.inUseBy.map((name) => redactor.redactString(name)) }),
      });
    case "ServiceCopyError":
      return new ServiceCopyError({
        ...baseFields(error, redactor, options),
        ...(error.service === undefined ? {} : { service: redactor.redactString(error.service) }),
      });
    case "ArtifactTransferError":
      return new ArtifactTransferError({
        ...baseFields(error, redactor, options),
        ...(error.artifactRef === undefined ? {} : { artifactRef: redactor.redactString(error.artifactRef) }),
      });
    case "ProviderSetupUnsupportedHostError":
      return new ProviderSetupUnsupportedHostError({
        ...setupFields(error, redactor),
        prerequisite: redactor.redactString(error.prerequisite),
        ...(error.host === undefined
          ? {}
          : {
              host: {
                id: redactor.redactString(error.host.id),
                versionId: redactor.redactString(error.host.versionId),
              },
            }),
      });
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

/**
 * Redact every provider error in a Cause. Effect carries a typed failure as a defect once cleanup or a
 * sibling also dies, so defects are redacted too; reason kinds, roles and annotations are unchanged.
 */
export const redactProviderCause = <E>(cause: Cause.Cause<E>, redactor: Redactor): Cause.Cause<E> =>
  mapDefectCause(
    mapFailureCause(cause, (error) =>
      isProviderError(error) ? redactProviderError(error, redactor) : error,
    ),
    (defect) => (isProviderError(defect) ? redactProviderError(defect, redactor) : defect),
  );
