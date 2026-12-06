import type { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { ContainerBringDownReceipt, ServiceShutdownObservation } from "@lando/sdk/schema";
import { Effect } from "effect";

import type { ProviderErrorContext } from "../engine-api.ts";
import { redactorFor } from "../redact.ts";
import type { ServiceStopOutcome } from "../service-stop-schedule.ts";
import {
  type ContainerBringDown,
  retainedShutdownObservations,
  withServiceStopFailures,
} from "../stop-container.ts";

type StoppedContainer = ContainerBringDown & { readonly containerId?: string };

export interface ContainersResult {
  readonly changed: boolean;
  readonly receipts: readonly ContainerBringDownReceipt[];
  readonly shutdownObservations: readonly ServiceShutdownObservation[];
}

type StopFailure = ProviderInternalError | ProviderUnavailableError;

export const foldServiceStopOutcomes = (
  stale: ContainersResult,
  outcomes: ReadonlyArray<ServiceStopOutcome<StoppedContainer, StopFailure>>,
  ctx: ProviderErrorContext,
): Effect.Effect<ContainersResult, StopFailure> => {
  let changed = stale.changed;
  const receipts: ContainerBringDownReceipt[] = [...stale.receipts];
  const seen = new Set(stale.receipts.flatMap((receipt) => receipt.containerId ?? []));
  const shutdownObservations: ServiceShutdownObservation[] = [...stale.shutdownObservations];
  const observedStale = new Set(stale.receipts.map((receipt) => String(receipt.service)));
  for (const outcome of outcomes) {
    const { service } = outcome;
    switch (outcome._tag) {
      case "Stopped": {
        const result = outcome.value;
        changed = changed || result.changed;
        if (result.containerId !== undefined && seen.has(result.containerId)) continue;
        // The old-named container already reported this service; its absent planned name adds nothing.
        const reportedStale = observedStale.has(String(service.name));
        shutdownObservations.push(
          ...result.shutdownObservations.filter(
            (observation) => !(reportedStale && observation.reason === "container-absent"),
          ),
        );
        if (result.containerId === undefined) {
          if (!reportedStale) receipts.push({ service: service.name, action: result.action });
          continue;
        }
        seen.add(result.containerId);
        const { changed: _, shutdownObservations: __, ...receipt } = result;
        receipts.push({ service: service.name, ...receipt });
        continue;
      }
      case "Failed":
        shutdownObservations.push(...retainedShutdownObservations(outcome.error));
        continue;
      case "NotAttempted":
        continue;
    }
  }
  const failed = outcomes.filter((outcome) => outcome._tag === "Failed");
  const primary = failed[0];
  if (primary === undefined) return Effect.succeed({ changed, receipts, shutdownObservations });
  return Effect.fail(
    withServiceStopFailures(
      primary.error,
      {
        service: primary.service.name,
        failedServices: failed.slice(1).map((peer) => ({
          service: peer.service.name,
          operation: peer.error.operation,
          message: peer.error.message,
        })),
        notAttemptedServices: outcomes.flatMap((outcome) =>
          outcome._tag === "NotAttempted" ? [outcome.service.name] : [],
        ),
        shutdownObservations,
      },
      redactorFor(ctx),
    ),
  );
};
