import {
  FailureRoleAnnotation,
  mapFailureCause,
  mergeFailure,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import {
  StateStoreError,
  WorkspaceExportError,
  WorkspaceNotStartedError,
  WorkspaceRemoveRefusedError,
  WorkspaceUncertainError,
  WorkspaceUseEndedError,
} from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Context, Effect, Exit, Option } from "effect";
import type {
  WorkspaceActivationError,
  WorkspaceCapabilityError,
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "./capabilities.ts";
import { guidance, remediationForReceipt, uncertainRemediation } from "./guidance.ts";
import type { WorkspaceIntent } from "./intent.ts";
import type { TargetBucket } from "./journal.ts";
import { ReplayedOwnerFailure, failWithOwnerReceipt, primaryWorkspaceFailure } from "./owner-failure.ts";
import { failureError, receipt, recordable, unavailable } from "./receipts.ts";
import { finish, quiesced } from "./settlement.ts";
import type { TargetJournal, TargetWorkspace } from "./state.ts";

export type FinalObservation = {
  readonly state: WorkspaceObservation;
  readonly failure: Cause.Cause<WorkspaceCapabilityError> | undefined;
};

export const commitWorkReceipt = <E extends WorkspaceActivationError = never>(
  write: Effect.Effect<WorkspaceReceipt, StateStoreError>,
  known: {
    readonly pending: WorkspaceReceipt;
    readonly observationFailure?: FinalObservation["failure"];
    readonly cause?: Cause.Cause<E>;
  },
) =>
  write.pipe(
    Effect.catchCause((storage) => {
      const { pending, observationFailure, cause } = known;
      if (cause !== undefined)
        return failWorkCause(
          cause,
          pending,
          mergeFailure(observationFailure ?? Cause.empty, storage, "cleanup"),
        );
      return failWorkCause(
        observationFailure === undefined ? storage : mergeFailure(observationFailure, storage, "cleanup"),
        pending,
      );
    }),
  );

export const primaryStepFailure = <E>(cause: Cause.Cause<E>) => {
  const reason = primaryFailureReason(cause);
  return reason !== undefined &&
    Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation) === undefined
    ? primaryWorkspaceFailure(cause)
    : undefined;
};

export const hasStateStoreFailure = (cause: Cause.Cause<{ readonly _tag: string }>) =>
  cause.reasons.some((reason) =>
    Cause.isFailReason(reason)
      ? reason.error._tag === "StateStoreError"
      : Cause.isDieReason(reason) && reason.defect instanceof StateStoreError,
  );

export const primaryPreflightFailure = <E extends { readonly _tag: string }>(cause: Cause.Cause<E>) =>
  Cause.hasInterrupts(cause) || hasStateStoreFailure(cause) ? undefined : primaryStepFailure(cause);

const withObservationFailure = <E>(
  cause: Cause.Cause<E>,
  observationFailure?: Cause.Cause<WorkspaceCapabilityError>,
) =>
  // Observation noise must not turn a pure interruption into a failure; storage errors still pass through.
  observationFailure === undefined ||
  (Cause.hasInterruptsOnly(cause) && !hasStateStoreFailure(observationFailure))
    ? cause
    : mergeFailure(cause, observationFailure, "peer");

export const workspaceDiagnostic = (error: WorkspaceActivationError | undefined) => {
  switch (error?._tag) {
    case "WorkspaceAdmissionError":
    case "WorkspaceExportError":
    case "WorkspaceMachineError":
    case "WorkspaceNotFoundError":
    case "WorkspaceNotStartedError":
    case "WorkspaceRemoveRefusedError":
    case "WorkspaceRequestError":
    case "WorkspaceSourceError":
    case "WorkspaceUnavailableError":
    case "WorkspaceUncertainError":
    case "WorkspaceUseEndedError":
      return error;
  }
};

export const presentWorkspaceFailure = (
  error: NonNullable<ReturnType<typeof workspaceDiagnostic>>,
  value: WorkspaceReceipt,
) => {
  const props = { message: error.message, context: { receipt: value } };
  switch (error._tag) {
    case "WorkspaceUncertainError":
      return new WorkspaceUncertainError({
        ...props,
        reason: error.reason,
        remediation: uncertainRemediation(value),
      });
    case "WorkspaceUnavailableError":
      return unavailable(value, error.message);
    case "WorkspaceNotStartedError":
      return new WorkspaceNotStartedError({
        ...props,
        reason: error.reason,
        remediation: remediationForReceipt(value, error.remediation),
      });
    case "WorkspaceExportError":
    case "WorkspaceUseEndedError": {
      const remediation = remediationForReceipt(value, error.remediation);
      return error._tag === "WorkspaceExportError"
        ? new WorkspaceExportError({ ...props, remediation, reason: error.reason })
        : new WorkspaceUseEndedError({ ...props, remediation, reason: error.reason });
    }
    case "WorkspaceRemoveRefusedError": {
      const [message, remediation] = guidance({ tag: "remove", reason: error.reason }, value);
      return new WorkspaceRemoveRefusedError({
        ...props,
        ...(value.delivery === "settled" ? { message } : {}),
        remediation,
        reason: error.reason,
        ...(error.items === undefined ? {} : { items: error.items }),
      });
    }
    default: {
      const failure = recordable(error);
      return failure === undefined || failure.tag === "owner"
        ? undefined
        : failureError(failure, value, value.delivery === "settled" ? undefined : error.message);
    }
  }
};

const reportWorkCause = <E extends WorkspaceActivationError>(
  cause: Cause.Cause<E>,
  value: WorkspaceReceipt,
) => {
  const reason = primaryFailureReason(cause);
  const primary = workspaceDiagnostic(primaryWorkspaceFailure(cause));
  if (reason === undefined || value.delivery !== "unfinished" || primary === undefined)
    return failWithOwnerReceipt(cause, value);
  const primaryRole = Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation);
  // Preserve mixed or unconfirmed diagnostics unless replacing a supplied receipt or updating recovery guidance.
  if (
    primary.context?.receipt === undefined &&
    primary._tag !== "WorkspaceUncertainError" &&
    !(primary._tag === "WorkspaceRemoveRefusedError" && value.method === "remove") &&
    (value.workspace === undefined ||
      primaryRole !== undefined ||
      Cause.hasDies(cause) ||
      Cause.hasInterrupts(cause))
  )
    return failWithOwnerReceipt(cause, value);
  const updated = presentWorkspaceFailure(primary, value);
  if (updated === undefined) return failWithOwnerReceipt(cause, value);
  return failWithOwnerReceipt(
    mapFailureCause(cause, (error, role) => (error === primary && role === primaryRole ? updated : error)),
    value,
  );
};

export const failWorkCause = <E extends WorkspaceActivationError>(
  cause: Cause.Cause<E>,
  value: WorkspaceReceipt,
  observationFailure?: Cause.Cause<WorkspaceCapabilityError>,
) => reportWorkCause(withObservationFailure(cause, observationFailure), value);

export const finalObservationDeadline = "30 seconds";

export const finishQuiescedStop = Effect.fnUntraced(function* (
  context: {
    readonly bucket: TargetBucket;
    readonly lifecycle: WorkspaceLifecycleCapability;
    readonly intent: WorkspaceIntent;
  },
  work: {
    readonly workspace: TargetWorkspace;
    readonly journal: TargetJournal;
    readonly warnings: readonly string[];
  },
) {
  const { workspace, journal, warnings } = work;
  const observed = yield* Effect.exit(
    Effect.scoped(context.lifecycle.observe(workspace)).pipe(
      Effect.map(quiesced),
      Effect.timeoutOption(finalObservationDeadline),
    ),
  );
  const pending = receipt(context.intent, { journal, warnings, access: "inspect" });
  if (Exit.isFailure(observed)) {
    const { cause } = observed;
    if (hasStateStoreFailure(cause) || Cause.hasDies(cause) || Cause.hasInterrupts(cause))
      return yield* failWorkCause(cause, pending);
    // An ordinary owner failure still permits the journaled stop; a workspace refusal does not.
    if (workspaceDiagnostic(primaryWorkspaceFailure(cause)) === undefined) return undefined;
    const write = finish(context.bucket, workspace, {
      warnings,
      checkpoint: { observation: { runtime: "unknown" } },
    });
    const value = yield* commitWorkReceipt(write, { pending, cause });
    return yield* failWorkCause(cause, value);
  }
  if (!Option.getOrUndefined(observed.value)) return undefined;
  return yield* commitWorkReceipt(finish(context.bucket, workspace, { warnings, alreadyQuiesced: true }), {
    pending,
  });
});

export const finishFailedStep = Effect.fnUntraced(function* (
  cause: Cause.Cause<WorkspaceCapabilityError>,
  observation: FinalObservation,
  context: {
    readonly bucket: TargetBucket;
    readonly workspace: TargetWorkspace;
    readonly warnings: readonly string[];
    readonly changedBeforeDeletion: boolean;
    readonly pending: WorkspaceReceipt;
  },
) {
  const primary = primaryStepFailure(cause);
  const failure = primary && recordable(primary);
  const value = yield* commitWorkReceipt(
    finish(context.bucket, context.workspace, {
      warnings: context.warnings,
      ...(failure !== undefined && context.changedBeforeDeletion
        ? { failure }
        : { checkpoint: { observation: observation.state } }),
    }),
    { pending: context.pending, observationFailure: observation.failure, cause },
  );
  const reported = withObservationFailure(cause, observation.failure);
  if (value.delivery !== "settled" || failure === undefined || failure.tag === "owner")
    return yield* reportWorkCause(reported, value);
  const diagnostic = primary instanceof ReplayedOwnerFailure ? undefined : workspaceDiagnostic(primary);
  const controllerError = diagnostic && presentWorkspaceFailure(diagnostic, value);
  if (controllerError === undefined) return yield* reportWorkCause(reported, value);
  return yield* failWithOwnerReceipt(
    mapFailureCause(reported, (error, role) =>
      error === primary && role === undefined ? controllerError : error,
    ),
    value,
  );
});
