import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type ContainerBringDownAction,
  type ContainerBringDownReceipt,
  type ContainerDisposition,
  type ServiceName,
  ServiceShutdownObservation,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Duration, Effect, Option, Schema } from "effect";
import { removeRuntimeContainer } from "./container-removal.ts";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { redactDetails, redactorFor, standaloneSecretsRedactor, withApiReason } from "./redact.ts";
import { type ShutdownIdentity, absentShutdown, observeShutdown } from "./shutdown-observation.ts";

const FailureFacts = Schema.Struct({ shutdownObservations: Schema.Array(ServiceShutdownObservation) });

export const retainedShutdownObservations = (
  error: ProviderInternalError | ProviderUnavailableError,
): ReadonlyArray<ServiceShutdownObservation> => {
  const existing = Schema.decodeUnknownOption(FailureFacts)(error.details);
  return Option.isSome(existing) ? existing.value.shutdownObservations : [];
};

// Leave room for shutdown observations in the redactor's 65,536-unit, 2,048-visit budget.
const MAX_REPORTED_SERVICES = 32;
const MAX_REPORTED_MESSAGE = 512;

interface StoppedServiceFailure {
  readonly service: ServiceName;
  readonly operation: string;
  readonly message: string;
}

interface ServiceStopFailureFacts {
  readonly service: ServiceName;
  /** Peers that failed, in reporting order; the primary is not repeated. */
  readonly failedServices: ReadonlyArray<StoppedServiceFailure>;
  readonly notAttemptedServices: ReadonlyArray<ServiceName>;
  readonly shutdownObservations: ReadonlyArray<ServiceShutdownObservation>;
}

// Callers classify a single failure reason, so peers belong in details, not the cause.
export const withServiceStopFailures = (
  error: ProviderInternalError | ProviderUnavailableError,
  facts: ServiceStopFailureFacts,
  redactor: Redactor,
): ProviderInternalError | ProviderUnavailableError => {
  const failedServices = facts.failedServices.slice(0, MAX_REPORTED_SERVICES).map((peer) => ({
    service: String(peer.service),
    operation: peer.operation,
    message: redactor.redactString(peer.message).slice(0, MAX_REPORTED_MESSAGE),
  }));
  const notAttemptedServices = facts.notAttemptedServices
    .slice(0, MAX_REPORTED_SERVICES)
    .map((service) => String(service));
  const failedOmitted = facts.failedServices.length - failedServices.length;
  const notAttemptedOmitted = facts.notAttemptedServices.length - notAttemptedServices.length;
  const details = {
    service: String(facts.service),
    shutdownObservations: facts.shutdownObservations,
    failedServices,
    ...(failedOmitted > 0 ? { failedServicesOmitted: failedOmitted } : {}),
    notAttemptedServices,
    ...(notAttemptedOmitted > 0 ? { notAttemptedServicesOmitted: notAttemptedOmitted } : {}),
  } satisfies Record<string, unknown>;
  const fields = {
    providerId: error.providerId,
    operation: error.operation,
    // Counts name every failure, not the bounded slice: the primary plus the untruncated peers.
    message: `${redactor.redactString(`Service "${facts.service}": ${error.message}`)} (${facts.failedServices.length + 1} failed, ${facts.notAttemptedServices.length} not attempted)`,
    remediation: error.remediation,
    cause: error,
    details: redactDetails(details, redactor),
  };
  switch (error._tag) {
    case "ProviderInternalError":
      return new ProviderInternalError(fields);
    case "ProviderUnavailableError":
      return new ProviderUnavailableError(fields);
    default: {
      const unreachable: never = error;
      return unreachable;
    }
  }
};

export const retainShutdownObservations = (
  error: ProviderInternalError | ProviderUnavailableError,
  observations: readonly ServiceShutdownObservation[],
): ProviderInternalError | ProviderUnavailableError => {
  if (observations.length === 0) return error;
  const shutdownObservations = [...observations, ...retainedShutdownObservations(error)];
  const fields = {
    providerId: error.providerId,
    operation: error.operation,
    message: error.message,
    remediation: error.remediation,
    cause: error,
    details: redactDetails({ shutdownObservations }, standaloneSecretsRedactor({})),
  };
  switch (error._tag) {
    case "ProviderInternalError":
      return new ProviderInternalError(fields);
    case "ProviderUnavailableError":
      return new ProviderUnavailableError(fields);
    default: {
      const unreachable: never = error;
      return unreachable;
    }
  }
};

/** What one container bring-down did, with the shutdown facts observed before any removal. */
export interface ContainerBringDown extends Pick<ContainerBringDownReceipt, "stopRequest"> {
  readonly changed: boolean;
  readonly action: ContainerBringDownAction;
  readonly shutdownObservations: readonly ServiceShutdownObservation[];
}

const absent = (identity: ShutdownIdentity): ContainerBringDown => ({
  changed: false,
  action: "absent",
  shutdownObservations: [absentShutdown(identity)],
});

/**
 * Stops one container by native id and keeps it. HTTP 404 is `absent` and 304 is `already-stopped`.
 * A stop the engine reported as failed still counts when inspection proves the container exited.
 */
export const stopContainer = Effect.fn("ContainerShutdown.stop")(function* (
  identity: ShutdownIdentity,
  options: { readonly api: EngineHttpApi; readonly ctx: ProviderErrorContext },
): Effect.fn.Return<ContainerBringDown, ProviderInternalError | ProviderUnavailableError> {
  if (identity.containerId === undefined) return absent(identity);
  const request = options.api.request;
  if (request === undefined) return yield* Effect.fail(missingApi(options.ctx, "bringDown.stop"));
  const [elapsed, response] = yield* request({
    method: "POST",
    path: `/containers/${encodeURIComponent(identity.containerId)}/stop`,
  }).pipe(Effect.timed);
  if (response.status === 404) return absent(identity);
  const stopped = response.status === 204 || response.status === 304;
  const { observation, ...grace } = yield* observeShutdown(
    { ...identity, containerId: identity.containerId },
    options,
  );
  // A failed stop that still left the container exited has done its job: Podman records a container
  // whose monitor died as exited when its stop fails, so otherwise only a retry would succeed.
  if (!stopped && observation.status !== "exited")
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: options.ctx.providerId,
        operation: "bringDown.stop",
        message: withApiReason(
          `Container stop failed with HTTP ${response.status}.`,
          response,
          redactorFor(options.ctx),
        ),
        remediation: options.ctx.remediation,
      }),
    );
  const alreadyStopped = response.status === 304;
  return {
    changed: !alreadyStopped,
    action: alreadyStopped ? "already-stopped" : "stopped",
    shutdownObservations: [observation],
    ...(response.status === 204
      ? { stopRequest: { elapsedMs: Math.floor(Duration.toMillis(elapsed)), ...grace } }
      : {}),
  };
});

/** Stops one container by native id, then removes it with its anonymous volumes. */
export const stopAndRemoveContainer = Effect.fn("ContainerShutdown.stopAndRemove")(function* (
  identity: ShutdownIdentity,
  options: { readonly api: EngineHttpApi; readonly ctx: ProviderErrorContext },
): Effect.fn.Return<ContainerBringDown, ProviderInternalError | ProviderUnavailableError> {
  const stopped = yield* stopContainer(identity, options);
  if (stopped.action === "absent" || identity.containerId === undefined) return stopped;
  const shutdownObservations = stopped.shutdownObservations;
  const removed = yield* removeRuntimeContainer(options.api, identity.containerId, {
    ...options.ctx,
    operation: "bringDown.remove",
  }).pipe(mapFailures((error) => retainShutdownObservations(error, shutdownObservations)));
  return {
    ...stopped,
    changed: stopped.changed || removed,
    action: removed ? "removed" : "absent",
  };
});

/** Applies one container disposition: `stop` keeps the container, `remove` deletes it. */
export const bringDownContainer = (
  identity: ShutdownIdentity,
  containers: ContainerDisposition,
  options: { readonly api: EngineHttpApi; readonly ctx: ProviderErrorContext },
) => (containers === "stop" ? stopContainer(identity, options) : stopAndRemoveContainer(identity, options));
