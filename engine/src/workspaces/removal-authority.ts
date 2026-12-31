import { mapDefectCause, mapFailureCause } from "@lando/sdk/command-result";
import { WorkspaceMachineError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Cause, Effect, Predicate } from "effect";
import { guidance } from "./guidance.ts";

const protocol = { tag: "machine", reason: "protocol" } as const;
export const gone = { tag: "request", reason: "removed" } as const;

export const presentRequestFailure = (
  failure: { readonly reason: WorkspaceRequestError["reason"] },
  props: Omit<ConstructorParameters<typeof WorkspaceRequestError>[0], "reason">,
) => {
  if (failure.reason === "removed" && failure !== gone) return protocolFailure();
  return new WorkspaceRequestError({ ...props, reason: failure.reason });
};

const protocolFailure = () => {
  const [message, remediation] = guidance(protocol);
  return new WorkspaceMachineError({ reason: protocol.reason, message, remediation });
};

// A capability error is not evidence of a target tombstone.
export const recordRequestFailure = (reason: WorkspaceRequestError["reason"]) =>
  reason === "removed" ? protocol : ({ tag: "request", reason } as const);

export const claimsRemoval = (error: unknown) =>
  Predicate.hasProperty(error, "_tag") &&
  error._tag === "WorkspaceRequestError" &&
  Predicate.hasProperty(error, "reason") &&
  error.reason === "removed";

const normalizeRemoval = <E>(error: E) => (claimsRemoval(error) ? protocolFailure() : error);

export const normalizeRemovalCause = <E>(cause: Cause.Cause<E>) =>
  cause.reasons.some(
    (reason) =>
      (Cause.isFailReason(reason) && claimsRemoval(reason.error)) ||
      (Cause.isDieReason(reason) && claimsRemoval(reason.defect)),
  )
    ? mapDefectCause(mapFailureCause(cause, normalizeRemoval), normalizeRemoval)
    : cause;

export const guardRemovalAuthority = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catchCause((cause) => Effect.failCause(normalizeRemovalCause(cause))));
