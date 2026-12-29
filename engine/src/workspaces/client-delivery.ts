import { annotateWorkspaceReceipt, mapFailureCause, mergeFailure } from "@lando/sdk/command-result";
import { WorkspaceMachineError, WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { type Cause, Effect, Exit } from "effect";
import type { WorkspaceMutationError, WorkspaceTargetError } from "./capabilities.ts";
import { learnReceipt } from "./client-observation.ts";
import {
  checkedFailure,
  failureReceipt,
  primaryReplyRole,
  replaceReceipt,
  wrongAnswer,
} from "./client-reply.ts";
import { type ClientMutation, prepareRequest } from "./client-request.ts";
import {
  type ClientRequest,
  type ClientStore,
  type WorkspaceClientBinding,
  allowedRecovery,
} from "./client-state.ts";
import type { WorkspaceIntent } from "./intent.ts";
import { primaryWorkspaceFailure, receiptFromOwnerCause } from "./owner-failure.ts";
import { recoveryActions } from "./receipts.ts";
import { claimsRemoval } from "./removal-authority.ts";

export type WorkspaceDispatch<R, E extends WorkspaceMutationError> = (
  intent: WorkspaceIntent,
  binding: WorkspaceClientBinding | undefined,
  metadata: { readonly resume: boolean },
) => Effect.Effect<WorkspaceReceipt, E, R>;

const recovery = (
  request: ClientRequest,
  delivery: WorkspaceReceipt["delivery"],
  denial?: WorkspaceMachineError["denial"],
): WorkspaceReceipt => {
  const { requestId, workspaceId, method, machine } = request.intent;
  const access = denial === "revoked" && (method === "create" || method === "start") ? "inspect" : "resume";
  return {
    requestId,
    workspaceId,
    method,
    machine,
    delivery,
    next: delivery === "unknown" || delivery === "unfinished" ? recoveryActions(request.intent, access) : [],
  };
};

// Only connection or hello failures can prove non-delivery without a peer receipt.
const beforeMethod = (error: WorkspaceMachineError): boolean => {
  switch (error.reason) {
    case "unknown-alias":
    case "not-bound":
    case "unreachable":
    case "host-unverified":
    case "host-key-changed":
    case "account-mismatch":
    case "installation-mismatch":
    case "command-missing":
    case "not-lando-v4":
      return true;
    case "denied":
      return error.denial === "unsupported-version";
    case "in-use":
    case "unknown-offer":
    case "offer-exists":
    case "protocol":
      return false;
    default:
      return error.reason satisfies never;
  }
};

const withReceipt = <E extends WorkspaceMutationError>(
  error: E,
  request: ClientRequest,
  retry: boolean,
): E | WorkspaceTargetError => {
  if (error._tag === "StateStoreError" || error._tag === "WorkspaceUseEndedError") return error;
  if (failureReceipt(error)) return checkedFailure(error, request.intent);
  switch (error._tag) {
    case "WorkspaceMachineError":
      return new WorkspaceMachineError({
        message: error.message,
        remediation: error.remediation,
        reason: error.reason,
        ...(error.denial !== undefined && { denial: error.denial }),
        context: {
          receipt: recovery(
            request,
            !retry && beforeMethod(error) ? "undelivered" : request.delivery,
            error.denial,
          ),
        },
      });
    case "WorkspaceUncertainError":
      return new WorkspaceUncertainError({
        message: error.message,
        remediation: error.remediation,
        reason: error.reason,
        context: { receipt: recovery(request, request.delivery) },
      });
    default:
      return error;
  }
};

type DeliveryAnswer = {
  readonly receipt: WorkspaceReceipt;
  // A local hello failure has no peer advice to preserve if another attempt was delivered.
  readonly undeliveredHello?: boolean;
};

const reconcileReceipt = (
  { receipt, undeliveredHello }: DeliveryAnswer,
  learned: Effect.Success<ReturnType<typeof learnReceipt>>,
  sent: ClientRequest,
): WorkspaceReceipt => {
  const delivery =
    receipt.delivery === "settled"
      ? "settled"
      : (learned?.request?.delivery ?? learned?.retiredDelivery ?? sent.delivery);
  const actionable =
    (delivery === "unknown" || delivery === "unfinished") &&
    (learned === undefined || learned.request !== undefined);
  const next = actionable
    ? allowedRecovery(
        learned ?? { offerRevoked: false, fenced: false, claimReleased: false },
        undeliveredHello ? recoveryActions(sent.intent) : receipt.next,
      )
    : [];
  if (delivery === receipt.delivery && next.length === 0 && receipt.next.length === 0) return receipt;
  return delivery === receipt.delivery && next === receipt.next ? receipt : { ...receipt, delivery, next };
};

const withoutLockedObservation = (
  { receipt, undeliveredHello }: DeliveryAnswer,
  sent: ClientRequest,
): WorkspaceReceipt => {
  // A failed send cannot disprove admission by another attempt while the ledger is unreadable.
  const delivery =
    receipt.delivery === "settled" || sent.delivery === "settled"
      ? "settled"
      : receipt.delivery === "unfinished" || sent.delivery === "unfinished"
        ? "unfinished"
        : "unknown";
  if (delivery === "settled") return { ...receipt, delivery, next: [] };
  const next = undeliveredHello
    ? recoveryActions(sent.intent, "inspect")
    : receipt.next.filter(({ kind }) => kind === "inspect");
  return { ...receipt, delivery, next };
};

export const dispatchRequest = Effect.fn("WorkspaceClient.mutate")(function* <
  R,
  E extends WorkspaceMutationError,
>(store: ClientStore, input: ClientMutation, dispatch: WorkspaceDispatch<R, E>) {
  const prepared = yield* prepareRequest(store, input);
  // The locked mutation has committed "unknown" and released its lock. A killed
  // or interrupted caller needs no cleanup to make this request resumable.
  const { intent } = prepared.request;
  const resume = "requestId" in input;
  if (intent.scope.offer) Object.freeze(intent.scope.offer);
  Object.freeze(intent.scope);
  Object.freeze(intent.machine);
  return yield* dispatch(Object.freeze(intent), prepared.binding, { resume }).pipe(
    Effect.catchCause(
      Effect.fnUntraced(function* (cause: Cause.Cause<E>) {
        const ownerReceipt = receiptFromOwnerCause(cause);
        const failure =
          ownerReceipt === undefined
            ? mapFailureCause(cause, (error) => withReceipt(error, prepared.request, resume))
            : cause;
        const error = primaryWorkspaceFailure(failure);
        const removed = claimsRemoval(error);
        const role = primaryReplyRole(failure);
        if (removed && role !== undefined) return yield* wrongAnswer();
        const receipt = ownerReceipt ?? (error && failureReceipt(error));
        if (!receipt) return yield* Effect.failCause(failure);
        const synthesized = ownerReceipt === undefined && error !== primaryWorkspaceFailure(cause);
        const answer = {
          receipt,
          undeliveredHello: synthesized && receipt.delivery === "undelivered",
        };
        const primaryReceipt = error && failureReceipt(error);
        const observation = yield* Effect.exit(
          learnReceipt(store, prepared, {
            receipt,
            primaryReceipt: ownerReceipt ? primaryReceipt : undefined,
            failed: true,
            removed,
            revoked: error?._tag === "WorkspaceMachineError" && error.denial === "revoked",
          }),
        );
        if (
          Exit.isFailure(observation) &&
          primaryWorkspaceFailure(observation.cause)?._tag !== "StateStoreError"
        )
          return yield* Effect.failCause(observation.cause);
        const revised = Exit.isSuccess(observation)
          ? reconcileReceipt(answer, observation.value, prepared.request)
          : withoutLockedObservation(answer, prepared.request);
        const reported =
          synthesized ||
          revised !== receipt ||
          (primaryReceipt !== undefined && primaryReceipt !== revised) ||
          error?._tag === "WorkspaceUncertainError"
            ? mapFailureCause(failure, (item, itemRole) =>
                item === error && itemRole === role ? replaceReceipt(item, revised) : item,
              )
            : failure;
        const causeWithReceipt = revised !== receipt ? annotateWorkspaceReceipt(reported, revised) : reported;
        return yield* Effect.failCause(
          Exit.isFailure(observation)
            ? mergeFailure(causeWithReceipt, observation.cause, "cleanup")
            : causeWithReceipt,
        );
      }),
    ),
    Effect.flatMap((receipt) =>
      learnReceipt(store, prepared, { receipt, failed: false, removed: false }).pipe(
        Effect.catchCause((cause) =>
          Effect.failCause(
            primaryWorkspaceFailure(cause)?._tag === "StateStoreError"
              ? annotateWorkspaceReceipt(cause, withoutLockedObservation({ receipt }, prepared.request))
              : cause,
          ),
        ),
        Effect.map((learned) => reconcileReceipt({ receipt }, learned, prepared.request)),
      ),
    ),
  );
});
