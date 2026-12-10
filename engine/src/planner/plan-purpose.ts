import type { CapabilityError, PublicationUnsupportedError } from "@lando/sdk/errors";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect, absurd } from "effect";

/** A refusal planning raises when the provider cannot realize part of a plan. */
type CapabilityRefusal = CapabilityError | PublicationUnsupportedError;

/**
 * Runs a refusal that only describes what the provider would have to create: a Compose knob or
 * field, an authored network, a route's shared network, service init, a resource, a published host
 * port, an agent socket, or an app feature. A caller planning for containers that already exist
 * never fails on one.
 *
 * Only refusals that produce no plan value belong here. A check whose answer a plan field needs
 * (a service type's own resolution, project-user mapping, data-tree ownership) is asserted for
 * both purposes, so it is never wrapped.
 */
export const creationOnly = <E extends CapabilityRefusal>(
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
export const creationOnlyFailures = <E extends CapabilityRefusal>(
  purpose: AppPlanPurpose,
  failures: ReadonlyArray<E>,
): Effect.Effect<void, E> =>
  creationOnly(
    purpose,
    failures.length === 0 ? Effect.void : Effect.forEach(failures, Effect.fail, { discard: true }),
  );
