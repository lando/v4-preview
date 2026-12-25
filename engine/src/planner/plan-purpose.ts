import type {
  CapabilityError,
  LandofileValidationError,
  PublicationUnsupportedError,
} from "@lando/sdk/errors";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect, absurd } from "effect";

type CreationRefusal = CapabilityError | PublicationUnsupportedError | LandofileValidationError;

/**
 * Runs a refusal that only describes what the provider would have to create: a Compose knob or
 * field, an authored network, a route's shared network, service init, a resource, a published host
 * port, an agent socket, an app feature, or a supervised service's stop settings. A caller planning
 * for containers that already exist never fails on one.
 *
 * Only refusals that produce no plan value belong here. A check whose answer a plan field needs
 * (a service type's own resolution, project-user mapping, data-tree ownership) is asserted for
 * both purposes, so it is never wrapped. Neither is the refusal of a required log file: existing
 * containers cannot serve it either.
 */
export const creationOnly = <E extends CreationRefusal>(
  purpose: AppPlanPurpose,
  refusal: Effect.Effect<void, E>,
): Effect.Effect<void, E> => {
  switch (purpose) {
    case "create":
      return refusal;
    case "existing":
      return Effect.void;
    default:
      return absurd(purpose);
  }
};

/** `creationOnly` for the refusal list a check collected, in declaration order. */
export const creationOnlyFailures = <E extends CreationRefusal>(
  purpose: AppPlanPurpose,
  failures: ReadonlyArray<E>,
): Effect.Effect<void, E> => creationOnly(purpose, Effect.forEach(failures, Effect.fail, { discard: true }));
