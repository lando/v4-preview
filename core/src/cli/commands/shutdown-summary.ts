/** Exit details and stop request times for the stop/destroy summaries. */

import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import type {
  ContainerBringDownReceipt,
  LandoCommandWarning,
  ServiceShutdownObservation,
} from "@lando/sdk/schema";
import { Effect } from "effect";

import { escapeDiagnosticText } from "../diagnostic-text";

export type ShutdownObservations = ReadonlyArray<ServiceShutdownObservation>;

type UnknownObservation = Extract<ServiceShutdownObservation, { readonly status: "unknown" }>;

const unknownReasonText = (reason: UnknownObservation["reason"]): string => {
  switch (reason) {
    case "container-absent":
      return "container absent";
    case "state-unavailable":
      return "state unavailable";
    case "not-exited":
      return "not exited";
    case "inspect-failed":
      return "inspect failed";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};

const statusText = (observation: ServiceShutdownObservation): string => {
  switch (observation.status) {
    case "exited":
      return observation.exitCode === undefined ? "exit code unknown" : `exit ${observation.exitCode}`;
    case "unknown":
      return unknownReasonText(observation.reason);
    default: {
      const unreachable: never = observation;
      return unreachable;
    }
  }
};

/** Daemon facts only: the exit state plus the OOMKilled bit when it was explicitly reported. */
export const shutdownDetailText = (observation: ServiceShutdownObservation): string =>
  [statusText(observation), ...(observation.oomKilled === true ? ["OOMKilled"] : [])].join(", ");

/** Attribution is only worth its width when the observations belong to more than one app. */
const spansApps = (observations: ShutdownObservations): boolean =>
  new Set(observations.map((observation) => observation.appId)).size > 1;

/**
 * Service rows for {@link teardownLine}: the stopped names in their original
 * order, with exit facts and stop timings joined only by exact container id.
 */
export const shutdownServiceRows = (
  names: ReadonlyArray<string>,
  observations: ShutdownObservations = [],
  containers: readonly ContainerBringDownReceipt[] = [],
): ReadonlyArray<string> => {
  if (observations.length === 0) return names;
  const attribute = spansApps(observations);
  const rendered = new Set<string>();
  const rows: string[] = [];
  for (const name of names) {
    if (rendered.has(name)) continue;
    const matches = observations.filter((observation) => observation.service === name);
    if (matches.length === 0) {
      rows.push(name);
      continue;
    }
    rendered.add(name);
    const details = matches.map((observation) => {
      const app = attribute ? `${observation.appId}: ` : "";
      const detail = `${app}${shutdownDetailText(observation)}`;
      const timing =
        observation.containerId === undefined
          ? undefined
          : containers.find(
              (receipt) =>
                receipt.service === observation.service && receipt.containerId === observation.containerId,
            )?.stopRequest;
      if (timing === undefined) return detail;
      const seconds = (timing.elapsedMs / 1000).toFixed(1);
      const grace = timing.gracePeriodSeconds;
      return `${detail}, ${seconds} s${grace === undefined ? "" : ` of ${grace} s grace`}`;
    });
    rows.push(`${name} (${details.join("; ")})`);
  }
  return rows;
};

/**
 * Coded warnings for the two facts that deserve stderr: an explicit OOMKilled
 * report and a failed inspection. An absent container, unavailable state, or a
 * bare non-zero exit code is routine and stays in the summary line.
 */
export const shutdownWarnings = (
  observations: ShutdownObservations | undefined,
): ReadonlyArray<LandoCommandWarning> => {
  if (observations === undefined) return [];
  const attribute = spansApps(observations);
  return observations.flatMap((observation) => {
    const subject = attribute ? `${observation.service} (${observation.appId})` : String(observation.service);
    const identity = {
      app: observation.appId,
      provider: observation.providerId,
      service: observation.service,
      ...(observation.containerId === undefined ? {} : { containerId: observation.containerId }),
    };
    const warnings: LandoCommandWarning[] = [];
    if (observation.oomKilled === true) {
      warnings.push({
        code: "LANDO_SERVICE_OOM_KILLED",
        message: `${subject}: runtime reported OOMKilled (${statusText(observation)}).`,
        remediation: "Check the service's memory usage and container memory limit.",
        context: identity,
      } satisfies LandoCommandWarning);
    }
    if (observation.status === "unknown" && observation.reason === "inspect-failed") {
      const { _tag, message, remediation } = observation.diagnostic;
      warnings.push({
        code: "LANDO_SHUTDOWN_STATE_UNKNOWN",
        message: `${subject}: shutdown state could not be inspected (${_tag}): ${escapeDiagnosticText(message)}`,
        remediation: escapeDiagnosticText(remediation),
        context: { ...identity, error: _tag },
      } satisfies LandoCommandWarning);
    }
    return warnings;
  });
};

export const publishShutdownWarnings = Effect.fnUntraced(function* (result: {
  readonly shutdownObservations?: ShutdownObservations;
}) {
  yield* publishCommandWarnings(shutdownWarnings(result.shutdownObservations));
});

/** Forward an engine teardown receipt's observations; a provider that did not observe contributes no field. */
export const receiptShutdownObservations = (receipt: {
  readonly services: ReadonlyArray<string>;
  readonly shutdownObservations?: ShutdownObservations;
}): { readonly shutdownObservations?: ShutdownObservations } =>
  receipt.shutdownObservations === undefined ? {} : { shutdownObservations: receipt.shutdownObservations };
