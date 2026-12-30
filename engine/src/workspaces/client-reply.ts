import {
  FailureRoleAnnotation,
  failureOutcomeFromCause,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import {
  WorkspaceAdmissionError,
  WorkspaceExportError,
  WorkspaceMachineError,
  WorkspaceNotFoundError,
  WorkspaceNotStartedError,
  WorkspaceRemoveRefusedError,
  WorkspaceRequestError,
  WorkspaceSourceError,
  WorkspaceUnavailableError,
  WorkspaceUncertainError,
  WorkspaceUseEndedError,
} from "@lando/sdk/errors";
import { type WorkspaceInfo, WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Context, Equal, Schema } from "effect";
import type { WorkspaceMutationError, WorkspaceTargetError } from "./capabilities.ts";
import { guidance, remediationForReceipt, unavailableRemediation, uncertainRemediation } from "./guidance.ts";
import type { WorkspaceIntent } from "./intent.ts";
import { ReplayedOwnerFailure, hasTypedReceipt } from "./owner-failure.ts";
import { claimsRemoval } from "./removal-authority.ts";

export const wrongAnswer = () =>
  new WorkspaceMachineError({
    reason: "protocol",
    message: "The machine's reply does not match the workspace request.",
    remediation: "Check the machine binding and run `lando workspace:status` before retrying.",
  });

export type ObservationTarget = Pick<WorkspaceIntent, "scope" | "machine" | "workspaceId"> &
  Partial<Pick<WorkspaceIntent, "requestId" | "method">>;

type ObservationReply = Pick<WorkspaceReceipt, "workspaceId"> &
  Partial<Pick<WorkspaceReceipt, "workspace" | "machine" | "requestId" | "method">>;

export const foreignObservation = (
  { scope, machine, workspaceId, requestId, method }: ObservationTarget,
  reply: ObservationReply,
) =>
  reply.workspaceId !== workspaceId ||
  (requestId !== undefined && reply.requestId !== requestId) ||
  (method !== undefined && reply.method !== method) ||
  (reply.workspace !== undefined &&
    (reply.workspace.workspaceId !== workspaceId ||
      reply.workspace.project !== scope.projectId ||
      reply.workspace.machine !== machine.alias)) ||
  (reply.machine !== undefined &&
    (reply.machine.alias !== machine.alias || reply.machine.installationId !== machine.installationId));

// The SDK can select a role-labelled reason for display when no unscoped failure exists.
export const primaryReplyRole = (cause: Cause.Cause<unknown>) => {
  const primary = primaryFailureReason(cause);
  return primary && Context.getOrUndefined(Cause.reasonAnnotations(primary), FailureRoleAnnotation);
};

export const checkedFailure = <E extends WorkspaceMutationError>(error: E, target: ObservationTarget) => {
  const receipt = failureReceipt(error);
  if (!receipt) return error;
  if (foreignObservation(target, receipt) || (claimsRemoval(error) && receipt.delivery !== "settled")) {
    return wrongAnswer();
  }
  return error;
};

export const failureReceipt = (error: WorkspaceMutationError) => {
  const receipt = "context" in error ? error.context?.receipt : undefined;
  return typeof receipt === "string" ? undefined : receipt;
};

const projectedReceipt = (error: unknown) => (hasTypedReceipt(error) ? error.context.receipt : undefined);

const fitsFailureReceipt =
  (target: ObservationTarget, info?: WorkspaceInfo) => (receipt: unknown, removed: boolean) =>
    receipt === undefined ||
    (matchesReceipt(target, receipt, info) && (!removed || receipt.delivery === "settled"));

// An ordinary owner failure may carry a revised receipt; a removal claim must not contradict itself.
export const checkPrimaryReply = (
  cause: Cause.Cause<WorkspaceMutationError>,
  target: ObservationTarget,
  info?: WorkspaceInfo,
) => {
  const outcome = failureOutcomeFromCause(cause);
  const removed = claimsRemoval(outcome.error);
  const typed = projectedReceipt(outcome.error);
  const annotated = outcome.workspaceReceipt;
  const fits = fitsFailureReceipt(target, info);
  const consistent = typed === undefined || annotated === undefined || Equal.equals(typed, annotated);
  if (
    (removed && primaryReplyRole(cause) !== undefined) ||
    !fits(typed, removed) ||
    !fits(annotated, removed) ||
    (removed && !consistent)
  )
    return undefined;
  return { outcome, consistent, removed: outcome.kind === "typed" && removed };
};

export const statusFailureVerdict = (
  cause: Cause.Cause<WorkspaceTargetError>,
  target: ObservationTarget,
  info: WorkspaceInfo,
): "protocol" | "removed" | "failed" => {
  const checked = checkPrimaryReply(cause, target, info);
  const fits = fitsFailureReceipt(target, info);
  if (
    !checked?.consistent ||
    checked.outcome.additionalErrors.some(({ error }) => !fits(projectedReceipt(error), claimsRemoval(error)))
  )
    return "protocol";
  return checked.removed ? "removed" : "failed";
};

export const replaceReceipt = (error: WorkspaceMutationError, receipt: WorkspaceReceipt) => {
  const previous = failureReceipt(error);
  const actionsWithdrawn =
    receipt.next.length === 0 &&
    (receipt.delivery === "unknown" || receipt.delivery === "unfinished" || (previous?.next.length ?? 0) > 0);
  const resumeWithdrawn =
    previous?.next.some(({ kind }) => kind === "resume") &&
    !receipt.next.some(({ kind }) => kind === "resume");
  const fallback = actionsWithdrawn
    ? "No recovery action is offered for this request."
    : resumeWithdrawn
      ? "Use only the recovery actions listed in this receipt."
      : error.remediation;
  const props = {
    message: error.message,
    remediation: remediationForReceipt(receipt, fallback),
    context: { receipt },
  };
  if (error instanceof ReplayedOwnerFailure) return new ReplayedOwnerFailure({ ...error, ...props });
  switch (error._tag) {
    case "WorkspaceAdmissionError":
      return new WorkspaceAdmissionError({
        ...error,
        ...props,
        remediation:
          error.reason === "busy" || error.reason === "in-progress"
            ? guidance({ tag: "admission", reason: error.reason }, receipt)[1]
            : props.remediation,
      });
    case "WorkspaceExportError":
      return new WorkspaceExportError({ ...error, ...props });
    case "WorkspaceMachineError":
      return new WorkspaceMachineError({
        ...error,
        ...props,
        remediation: guidance(
          {
            tag: "machine",
            reason: error.reason,
            ...(error.denial !== undefined && { denial: error.denial }),
          },
          receipt,
          fallback,
        )[1],
      });
    case "WorkspaceNotFoundError":
      return new WorkspaceNotFoundError({ ...error, ...props });
    case "WorkspaceNotStartedError":
      return new WorkspaceNotStartedError({ ...error, ...props });
    case "WorkspaceRemoveRefusedError":
      return new WorkspaceRemoveRefusedError({
        ...error,
        ...props,
        remediation: guidance({ tag: "remove", reason: error.reason }, receipt, fallback)[1],
      });
    case "WorkspaceRequestError":
      return new WorkspaceRequestError({ ...error, ...props });
    case "WorkspaceSourceError":
      return new WorkspaceSourceError({ ...error, ...props });
    case "WorkspaceUnavailableError":
      return new WorkspaceUnavailableError({
        ...error,
        ...props,
        remediation: unavailableRemediation(receipt),
      });
    case "WorkspaceUncertainError":
      return new WorkspaceUncertainError({ ...error, ...props, remediation: uncertainRemediation(receipt) });
    case "WorkspaceUseEndedError":
      return new WorkspaceUseEndedError({ ...error, ...props });
    default:
      return error;
  }
};

export const matchesReceipt = (
  target: ObservationTarget,
  receipt: unknown,
  info?: WorkspaceInfo,
): receipt is WorkspaceReceipt =>
  Schema.is(WorkspaceReceipt)(receipt) &&
  !foreignObservation(target, receipt) &&
  (!info ||
    !receipt.workspace ||
    (receipt.workspace.name === info.name && receipt.workspace.commit === info.commit));
