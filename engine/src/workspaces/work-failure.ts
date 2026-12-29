import {
  FailureRoleAnnotation,
  mapFailureCause,
  mergeFailure,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import { StateStoreError, WorkspaceRemoveRefusedError, WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Context, Effect, Exit, Option } from "effect";
import type {
  WorkspaceCapabilityError,
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "./capabilities.ts";
import { remediationForReceipt, uncertainRemediation } from "./guidance.ts";
import type { WorkspaceIntent } from "./intent.ts";
import type { TargetBucket } from "./journal.ts";
import { failWithOwnerReceipt, primaryWorkspaceFailure } from "./owner-failure.ts";
import { failureError, receipt, recordable, uncertain } from "./receipts.ts";
import { finish, quiesced } from "./settlement.ts";
import type { TargetJournal, TargetWorkspace } from "./state.ts";

export type FinalObservation = {
  readonly state: WorkspaceObservation;
  readonly failure: Cause.Cause<WorkspaceCapabilityError> | undefined;
};

export const commitWorkReceipt = <E = never>(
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

const reportWorkCause = <E>(cause: Cause.Cause<E>, value: WorkspaceReceipt) => {
  const reason = primaryFailureReason(cause);
  const primary = primaryWorkspaceFailure(cause);
  if (reason === undefined || value.delivery !== "unfinished") return failWithOwnerReceipt(cause, value);
  const context = { receipt: value };
  const updated =
    primary instanceof WorkspaceUncertainError
      ? new WorkspaceUncertainError({
          reason: primary.reason,
          message: primary.message,
          remediation: uncertainRemediation(value),
          context,
        })
      : primary instanceof WorkspaceRemoveRefusedError && value.method === "remove"
        ? new WorkspaceRemoveRefusedError({
            reason: primary.reason,
            message: primary.message,
            remediation: remediationForReceipt(value, primary.remediation),
            context,
          })
        : undefined;
  if (updated === undefined) return failWithOwnerReceipt(cause, value);
  const primaryRole = Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation);
  return failWithOwnerReceipt(
    mapFailureCause(cause, (error, role) => (error === primary && role === primaryRole ? updated : error)),
    value,
  );
};

export const failWorkCause = <E>(
  cause: Cause.Cause<E>,
  value: WorkspaceReceipt,
  observationFailure?: Cause.Cause<WorkspaceCapabilityError>,
) => reportWorkCause(withObservationFailure(cause, observationFailure), value);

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
      Effect.timeoutOption("5 seconds"),
    ),
  );
  const pending = receipt(context.intent, { journal, warnings, access: "inspect" });
  if (Exit.isFailure(observed)) {
    if (
      hasStateStoreFailure(observed.cause) ||
      Cause.hasDies(observed.cause) ||
      Cause.hasInterrupts(observed.cause)
    )
      return yield* failWorkCause(observed.cause, pending);
    return undefined;
  }
  if (!Option.getOrUndefined(observed.value)) return undefined;
  return yield* commitWorkReceipt(finish(context.bucket, workspace, { warnings, alreadyQuiesced: true }), {
    pending,
  });
});

export const reportsObservationFailure = (cause: Cause.Cause<WorkspaceCapabilityError>) => {
  const primary = primaryWorkspaceFailure(cause);
  return (
    primary === undefined ||
    recordable(primary)?.tag === "owner" ||
    Cause.hasDies(cause) ||
    Cause.hasInterrupts(cause)
  );
};

const reportStepFailure = (
  cause: Cause.Cause<WorkspaceCapabilityError>,
  observationFailure: FinalObservation["failure"],
  value: WorkspaceReceipt,
) => {
  const primary = primaryStepFailure(cause);
  const failure = primary && recordable(primary);
  const reported = withObservationFailure(cause, observationFailure);
  if (
    (primary instanceof WorkspaceRemoveRefusedError &&
      value.method === "remove" &&
      value.delivery === "unfinished") ||
    primary === undefined ||
    primary._tag === "StateStoreError" ||
    failure?.tag === "owner" ||
    Cause.hasDies(reported) ||
    Cause.hasInterrupts(reported)
  ) {
    return reportWorkCause(reported, value);
  }
  const controllerError = failure === undefined ? uncertain(value) : failureError(failure, value);
  return failWithOwnerReceipt(
    mapFailureCause(reported, (error, role) =>
      error === primary && role === undefined ? controllerError : error,
    ),
    value,
  );
};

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
  return yield* reportStepFailure(cause, observation.failure, value);
});
