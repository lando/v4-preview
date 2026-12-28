import { mapFailures, withDeadline } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type ContainerBringDownAction,
  type ContainerBringDownReceipt,
  type ContainerDisposition,
  type ServiceName,
  type ServicePlan,
  ServiceShutdownObservation,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Duration, Effect, Option, Schema } from "effect";
import { removeRuntimeContainer } from "./container-removal.ts";
import type { EngineHttpApi, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { readComposeStopKnobs } from "./podman/compose-knobs.ts";
import type { StopGrace } from "./podman/inspect-stop.ts";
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
  // Counts name every failure, not the bounded slice: the primary plus the untruncated peers.
  const others = [
    ...(facts.failedServices.length > 0 ? [`${facts.failedServices.length} more failed`] : []),
    ...(facts.notAttemptedServices.length > 0 ? [`${facts.notAttemptedServices.length} not attempted`] : []),
  ];
  const headline = `Service "${facts.service}" failed to shut down${others.length > 0 ? ` (${others.join(", ")})` : ""}.`;
  const fields = {
    providerId: error.providerId,
    operation: error.operation,
    // Kept as its own sentences: a report prints the cause again unless its sentences appear here unchanged.
    message: redactor.redactString(`${headline} ${error.message}`),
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

/** What an engine applies when a container carries no stop timeout of its own. */
const DEFAULT_STOP_GRACE_SECONDS = 10;
/** Time past the grace period for the engine to kill the container, reap it, and answer. */
const STOP_ANSWER_MARGIN_SECONDS = 30;
/** Further time for a restart, which answers only once the container has started again. */
const START_ANSWER_MARGIN_SECONDS = 30;
/** Past 2^31-1 ms a JavaScript timer fires at once, so a longer deadline is no deadline at all. */
const MAX_DEADLINE_SECONDS = Math.floor(2_147_483_647 / 1000);

type StoppingAction = "stop" | "restart";

/**
 * Seconds a request that waits for a container to stop, or to restart, may take, or `undefined` for no deadline.
 * An `unread` grace gets none: a limit shorter than the real grace would abandon a healthy shutdown,
 * and a silent engine ends the request anyway.
 */
export const stopDeadlineSeconds = (
  grace: StopGrace,
  action: StoppingAction = "stop",
): number | undefined => {
  const margin = STOP_ANSWER_MARGIN_SECONDS + (action === "restart" ? START_ANSWER_MARGIN_SECONDS : 0);
  switch (grace.kind) {
    case "unlimited":
    case "unread":
      return undefined;
    case "unknown":
      return DEFAULT_STOP_GRACE_SECONDS + margin;
    case "finite":
      return grace.seconds + margin > MAX_DEADLINE_SECONDS ? undefined : grace.seconds + margin;
    default:
      return grace satisfies never;
  }
};

const stopTimedOutMessage = (seconds: number, grace: StopGrace, action: StoppingAction): string => {
  const allowed =
    grace.kind === "unknown"
      ? `the default stop grace period of ${DEFAULT_STOP_GRACE_SECONDS} seconds`
      : "its stop grace period";
  return action === "restart"
    ? `The container did not restart within ${seconds} seconds: ${allowed} plus ${STOP_ANSWER_MARGIN_SECONDS} seconds to finish stopping and ${START_ANSWER_MARGIN_SECONDS} seconds to start.`
    : `The container did not stop within ${seconds} seconds: ${allowed} plus ${STOP_ANSWER_MARGIN_SECONDS} seconds for the runtime to answer.`;
};

/**
 * Bounds an engine request that answers only once a container has stopped or restarted. The deadline holds in
 * uninterruptible cleanup too, because the race runs the request in its own interruptible fiber.
 */
export const withinStopDeadline = <A, E, R>(
  request: Effect.Effect<A, E, R>,
  grace: StopGrace,
  action: StoppingAction = "stop",
) => {
  const seconds = stopDeadlineSeconds(grace, action);
  return seconds === undefined
    ? Effect.map(request, (value) => ({ _tag: "Completed" as const, value }))
    : withDeadline(Effect.interruptible(request), Duration.seconds(seconds)).pipe(
        Effect.map((outcome) =>
          outcome._tag === "Completed"
            ? outcome
            : { _tag: "TimedOut" as const, seconds, message: stopTimedOutMessage(seconds, grace, action) },
        ),
      );
};

type PlannedStop = Pick<ServicePlan, "extensions">;

/** Replaces a grace no inspection could read with the one the service plan asks for, if any. */
export const orPlannedStopGrace = (grace: StopGrace, planned: PlannedStop | undefined): StopGrace => {
  if (grace.kind !== "unread" || planned === undefined) return grace;
  const seconds = readComposeStopKnobs(planned).timeoutSeconds;
  return seconds === undefined ? grace : { kind: "finite", seconds };
};

const absent = (identity: ShutdownIdentity): ContainerBringDown => ({
  changed: false,
  action: "absent",
  shutdownObservations: [absentShutdown(identity)],
});

interface StopContainerOptions {
  readonly api: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
}

interface StopGraceOptions {
  /** The grace of a container the caller has already inspected; saves a second inspection. */
  readonly grace?: StopGrace;
  /** The service the container was planned from, for its grace when the inspection fails. */
  readonly planned?: PlannedStop | undefined;
  /**
   * For cleanup that must end even while the engine still answers pings: a short inspection, and the
   * default deadline when the grace sets none. Giving up on the wait does not kill the container.
   */
  readonly alwaysEnds?: boolean;
}

type StopAttempt =
  | { readonly _tag: "Answered"; readonly elapsed: Duration.Duration; readonly response: EngineHttpResponse }
  /** The engine never answered, but the container is stopped or gone. */
  | { readonly _tag: "Settled"; readonly result: ContainerBringDown }
  /** The engine never answered and the container is not known to have stopped, so it must not be removed. */
  | { readonly _tag: "Stalled"; readonly error: ProviderUnavailableError };

/** Asks the engine to stop one container, waiting no longer than its grace period allows. */
export const attemptStop = Effect.fnUntraced(function* (
  identity: ShutdownIdentity & { readonly containerId: string },
  grace: StopGrace,
  options: StopContainerOptions,
): Effect.fn.Return<StopAttempt, ProviderInternalError | ProviderUnavailableError> {
  const request = options.api.request;
  if (request === undefined) return yield* Effect.fail(missingApi(options.ctx, "bringDown.stop"));
  const outcome = yield* withinStopDeadline(
    request({
      method: "POST",
      path: `/containers/${encodeURIComponent(identity.containerId)}/stop`,
    }).pipe(Effect.timed),
    grace,
  );
  if (outcome._tag === "Completed") {
    const [elapsed, response] = outcome.value;
    return { _tag: "Answered", elapsed, response };
  }
  const { observation } = yield* observeShutdown(identity, options);
  if (observation.status === "exited")
    return {
      _tag: "Settled",
      result: { changed: true, action: "stopped", shutdownObservations: [observation] },
    };
  if (observation.reason === "container-absent") return { _tag: "Settled", result: absent(identity) };
  return {
    _tag: "Stalled",
    error: new ProviderUnavailableError({
      providerId: options.ctx.providerId,
      operation: "bringDown.stop",
      message: `${outcome.message} It was not removed.`,
      remediation: options.ctx.remediation,
      details: redactDetails(
        { shutdownObservations: [observation], stopDeadlineSeconds: outcome.seconds },
        redactorFor(options.ctx),
      ),
    }),
  };
});

/**
 * Stops one container by native id and keeps it. HTTP 404 is `absent` and 304 is `already-stopped`.
 * A stop the engine failed or never answered still counts when inspection proves the container exited.
 * The deadline follows the grace the container itself carries, not the plan's: a changed
 * `stop_grace_period` applies only once the container is replaced.
 */
export const stopContainer = Effect.fn("ContainerShutdown.stop")(function* (
  identity: ShutdownIdentity,
  options: StopContainerOptions & StopGraceOptions,
): Effect.fn.Return<ContainerBringDown, ProviderInternalError | ProviderUnavailableError> {
  if (identity.containerId === undefined) return absent(identity);
  const target = { ...identity, containerId: identity.containerId };
  let grace = options.grace;
  if (grace === undefined) {
    const before = yield* observeShutdown(target, { ...options, patient: options.alwaysEnds !== true });
    if (before.observation.reason === "container-absent") return absent(identity);
    grace = orPlannedStopGrace(before.stopGrace, options.planned);
  }
  if (options.alwaysEnds === true && stopDeadlineSeconds(grace) === undefined) grace = { kind: "unknown" };
  const attempt = yield* attemptStop(target, grace, options);
  if (attempt._tag === "Stalled") return yield* Effect.fail(attempt.error);
  if (attempt._tag === "Settled") return attempt.result;
  const { elapsed, response } = attempt;
  if (response.status === 404) return absent(identity);
  const stopped = response.status === 204 || response.status === 304;
  const { observation, stopGrace } = yield* observeShutdown(target, options);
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
            ...(stopGrace.kind === "finite" ? { gracePeriodSeconds: stopGrace.seconds } : {}),
          },
        }
      : {}),
  };
});

/** Stops one container by native id, then removes it with its anonymous volumes. */
export const stopAndRemoveContainer = Effect.fn("ContainerShutdown.stopAndRemove")(function* (
  identity: ShutdownIdentity,
  options: StopContainerOptions & StopGraceOptions,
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
  options: StopContainerOptions & StopGraceOptions,
) => (containers === "stop" ? stopContainer(identity, options) : stopAndRemoveContainer(identity, options));
