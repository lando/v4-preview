import { mapFailures, withDeadline } from "@lando/sdk/command-result";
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
import {
  type ShutdownIdentity,
  type StopGrace,
  absentShutdown,
  observeShutdown,
} from "./shutdown-observation.ts";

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

/** Engine default grace when inspection carries no usable timeout: ten seconds, as documented. */
const DEFAULT_STOP_GRACE_SECONDS = 10;
/**
 * Transport margin past the grace period. The engine still has to deliver the kill, reap the
 * container, and answer after the grace expires, and a zero grace kills immediately, so the
 * margin is the whole deadline there; it never shortens the cleanup the grace allows.
 */
const STOP_TRANSPORT_MARGIN_SECONDS = 30;
/**
 * Largest grace whose deadline a JavaScript timer can still represent (2^31-1 ms). A longer
 * configured grace is legitimate cleanup no client deadline may truncate, and a timer past
 * this bound can fire early, so it is treated as unlimited instead of risking that.
 */
const MAX_BOUNDED_STOP_GRACE_SECONDS = Math.floor(2_147_483_647 / 1000) - STOP_TRANSPORT_MARGIN_SECONDS;

/**
 * How long the stop request itself may take, or `undefined` for no client deadline.
 * Finite grace (including zero) gets grace plus margin; `unknown` gets the engine default
 * plus margin, which also bounds a daemon too hung to answer the pre-stop inspection;
 * `unlimited` and timer-overflowing grace get no deadline. Cancelling the client request
 * never kills the container: the engine-side stop keeps its own grace either way.
 */
export const stopTransportDeadline = (grace: StopGrace): Duration.Duration | undefined => {
  switch (grace.kind) {
    case "unlimited":
      return undefined;
    case "unknown":
      return Duration.seconds(DEFAULT_STOP_GRACE_SECONDS + STOP_TRANSPORT_MARGIN_SECONDS);
    case "finite":
      return grace.seconds > MAX_BOUNDED_STOP_GRACE_SECONDS
        ? undefined
        : Duration.seconds(grace.seconds + STOP_TRANSPORT_MARGIN_SECONDS);
    default:
      return grace satisfies never;
  }
};

const absent = (identity: ShutdownIdentity): ContainerBringDown => ({
  changed: false,
  action: "absent",
  shutdownObservations: [absentShutdown(identity)],
});

/**
 * Stops one container by native id and keeps it. HTTP 404 is `absent` and 304 is `already-stopped`.
 * A stop the engine reported as failed still counts when inspection proves the container exited.
 * The stop request is bounded by the container's effective grace plus a transport margin (see
 * `stopTransportDeadline`); on timeout the container is inspected again, an exited container
 * still counts as stopped, and any other state fails with that observation retained and no
 * removal attempted, so teardown ownership stays with the caller for a retry.
 */
export const stopContainer = Effect.fn("ContainerShutdown.stop")(function* (
  identity: ShutdownIdentity,
  options: { readonly api: EngineHttpApi; readonly ctx: ProviderErrorContext },
): Effect.fn.Return<ContainerBringDown, ProviderInternalError | ProviderUnavailableError> {
  if (identity.containerId === undefined) return absent(identity);
  const containerId = identity.containerId;
  const request = options.api.request;
  if (request === undefined) return yield* Effect.fail(missingApi(options.ctx, "bringDown.stop"));
  // Effective grace comes from the container itself, not the plan: a changed stop_grace_period
  // only applies once the container is replaced. Callers that already inspected pass it in.
  // Inspections stay in the caller's interruptibility: observeShutdown bounds itself with
  // timeoutOrElse, whose internal race fires even in uninterruptible cleanup (covered by
  // the hung-inspect cleanup test), while wrapping it in Effect.interruptible would kill
  // it instantly there (a completion job stopping after cancellation), before the stop
  // request is ever sent.
  let grace = identity.stopGrace;
  if (grace === undefined) {
    const before = yield* observeShutdown({ ...identity, containerId }, options);
    if (before.observation.reason === "container-absent") return absent(identity);
    grace = before.stopGrace;
  }
  const deadline = stopTransportDeadline(grace);
  const stop = request({
    method: "POST",
    path: `/containers/${encodeURIComponent(containerId)}/stop`,
  }).pipe(Effect.timed);
  // The deadline race forks the transport, so it can cancel it even when the caller cannot
  // be interrupted; caller cancellation still interrupts it and propagates untouched. With
  // no deadline the stop simply inherits the caller's interruptibility.
  const outcome =
    deadline === undefined
      ? { _tag: "Completed" as const, value: yield* stop }
      : yield* withDeadline(Effect.interruptible(stop), deadline);
  if (outcome._tag === "TimedOut") {
    const { observation } = yield* observeShutdown({ ...identity, containerId }, options);
    if (observation.status === "exited")
      return { changed: true, action: "stopped", shutdownObservations: [observation] };
    if (observation.reason === "container-absent") return absent(identity);
    const seconds = deadline === undefined ? 0 : Math.round(Duration.toSeconds(deadline));
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: options.ctx.providerId,
        operation: "bringDown.stop",
        message:
          `Container stop request did not complete within ${seconds} seconds ` +
          "(the configured shutdown grace plus a transport margin). " +
          "The container may still be stopping; no removal was attempted.",
        remediation: options.ctx.remediation,
        details: redactDetails(
          { shutdownObservations: [observation], stopDeadlineSeconds: seconds },
          redactorFor(options.ctx),
        ),
      }),
    );
  }
  const [elapsed, response] = outcome.value;
  if (response.status === 404) return absent(identity);
  const stopped = response.status === 204 || response.status === 304;
  const { observation, gracePeriodSeconds } = yield* observeShutdown({ ...identity, containerId }, options);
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
        details: redactDetails({ shutdownObservations: [observation] }, redactorFor(options.ctx)),
      }),
    );
  const alreadyStopped = response.status === 304;
  return {
    changed: !alreadyStopped,
    action: alreadyStopped ? "already-stopped" : "stopped",
    shutdownObservations: [observation],
    ...(response.status === 204
      ? {
          stopRequest: {
            elapsedMs: Math.floor(Duration.toMillis(elapsed)),
            ...(gracePeriodSeconds === undefined ? {} : { gracePeriodSeconds }),
          },
        }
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
