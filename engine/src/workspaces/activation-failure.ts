import { isProviderError } from "@lando/redaction/provider-error";
import { mapFailureCause } from "@lando/sdk/command-result";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit, type Scope } from "effect";
import type { CompletedStep, WorkspaceActivationError } from "./capabilities.ts";
import type { TargetBucket } from "./journal.ts";
import { failureError, recordable, uncertain } from "./receipts.ts";
import { finish, stopped } from "./settlement.ts";
import type { TargetWorkspace } from "./state.ts";
import {
  type FinalObservation,
  commitWorkReceipt,
  failWorkCause,
  primaryStepFailure,
} from "./work-failure.ts";

export const startFailed = { tag: "start", reason: "start-failed" } as const;

const activationVerdict = (error: WorkspaceActivationError) => {
  switch (error._tag) {
    case "WorkspaceAdmissionError":
    case "WorkspaceRequestError":
    case "WorkspaceMachineError":
    case "WorkspaceNotStartedError":
    case "WorkspaceSourceError":
    case "WorkspaceRemoveRefusedError":
    case "WorkspaceNotFoundError":
    case "HostApprovalRequiredError":
    case "NoProviderInstalledError":
    case "ServiceNotReadyError":
      return recordable(error);
    case "StateStoreError":
    case "WorkspaceExportError":
    case "WorkspaceUnavailableError":
    case "WorkspaceUncertainError":
    case "WorkspaceUseEndedError":
      return "indeterminate";
    default:
      return isProviderError(error) ? recordable(error) : "unlisted";
  }
};

export const attemptActivation = Effect.fnUntraced(function* (
  operation: Effect.Effect<CompletedStep, WorkspaceActivationError, Scope.Scope>,
) {
  let primary: WorkspaceActivationError | undefined;
  // A scope finalizer cannot turn an otherwise successful operation into a failed activation verdict.
  const attempted = yield* Effect.exit(
    Effect.scoped(
      operation.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) || Cause.hasInterrupts(exit.cause)) return;
            primary = primaryStepFailure(exit.cause);
          }),
        ),
      ),
    ),
  );
  return Exit.isSuccess(attempted)
    ? ({ kind: "complete", completed: attempted.value } as const)
    : ({ kind: "activation-failed", cause: attempted.cause, primary } as const);
});

export const finishFailedActivation = Effect.fnUntraced(function* (
  attempt: Extract<Effect.Success<ReturnType<typeof attemptActivation>>, { kind: "activation-failed" }>,
  observation: FinalObservation,
  context: {
    readonly bucket: TargetBucket;
    readonly workspace: TargetWorkspace;
    readonly warnings: readonly string[];
    readonly pending: WorkspaceReceipt;
  },
) {
  const { cause, primary } = attempt;
  const classified = primary === undefined ? undefined : activationVerdict(primary);
  const canSettle =
    classified !== undefined &&
    classified !== "indeterminate" &&
    stopped(observation.state) &&
    !Cause.hasInterrupts(cause);
  const value = yield* commitWorkReceipt(
    finish(context.bucket, context.workspace, {
      warnings: context.warnings,
      ...(canSettle
        ? { failure: classified === "unlisted" ? startFailed : classified }
        : { checkpoint: { observation: observation.state } }),
    }),
    { pending: context.pending, observationFailure: observation.failure, cause },
  );
  const controllerError =
    classified === "indeterminate"
      ? uncertain(value)
      : classified !== undefined && classified !== "unlisted" && classified.tag !== "owner"
        ? failureError(classified, value)
        : undefined;
  const reported =
    controllerError === undefined
      ? cause
      : mapFailureCause(cause, (error, role) =>
          error === primary && role === undefined ? controllerError : error,
        );
  return yield* failWorkCause(reported, value, observation.failure);
});
