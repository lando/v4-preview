import {
  annotateFailureRole,
  failureOutcomeFromCause,
  mapDefectCause,
  mapFailureCause,
  mapFailures,
  mergeFailure,
} from "@lando/sdk/command-result";
import {
  BuildPhaseFailedError,
  type BuildStepFailedError,
  ProviderInternalError,
  StateStoreError,
} from "@lando/sdk/errors";
import type { BuildAppError } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { Cause, Effect } from "effect";
import { type AppBuildAttempt, appBuildResultWarning } from "./build-app-disposition.ts";
import { isScratchPlan } from "./build-app-kind.ts";
import type { AppStep } from "./build-app-plan.ts";
import type { AppBuildInput } from "./build-app-step-runner.ts";
import { BuildOwner } from "./build-owner.ts";
import {
  type AppBuildResult,
  buildResultsError,
  markBuildResultUsed,
  openAppBuildResults,
  recordBuildResult,
} from "./build-results.ts";
import { publishCommandWarnings } from "./command-warnings.ts";

type AppStepReceipt = { readonly durationMs: number } & (
  | { readonly outcome: "complete"; readonly exitCode?: number }
  | { readonly outcome: "fail"; readonly failure?: BuildStepFailedError }
);

export const makeAppBuildReceipts = (input: AppBuildInput) => {
  const bucket = openAppBuildResults(input.stateStore, BuildOwner.fromPlan(input.plan));
  /** Records the step's result; `false` when a failed step's result could not be recorded and only warned. */
  const record = Effect.fnUntraced(function* (
    appStep: AppStep,
    attempt: AppBuildAttempt,
    receipt: AppStepReceipt,
  ): Effect.fn.Return<boolean, BuildAppError> {
    const { step } = appStep;
    const exitCode = receipt.outcome === "complete" ? receipt.exitCode : receipt.failure?.exitCode;
    const wrapStorageFailure = (cause: StateStoreError) =>
      receipt.outcome === "complete"
        ? new ProviderInternalError({
            providerId: input.provider.id,
            operation: "buildResults",
            cause,
            message: input.redaction.redactor.redactString(
              `Build step ${step.id} completed, but its result could not be recorded.`,
            ),
            remediation: storeErrorRemediation(
              cause,
              "Check access to the build-results cache before retrying. The command already ran; retrying may run it again.",
            ),
            details: {
              step: step.id,
              service: step.service,
              phase: "app",
              buildKey: step.buildKey,
              transcriptPath: attempt.transcriptPath,
            },
          })
        : buildResultsError(input.provider.id, cause);
    const persist = Effect.gen(function* () {
      yield* recordBuildResult(yield* bucket, {
        phase: "app",
        service: step.service,
        step: step.id,
        buildKey: step.buildKey,
        ...(attempt.containerId === undefined ? {} : { containerId: attempt.containerId }),
        transcriptPath: attempt.transcriptPath,
        durationMs: receipt.durationMs,
        outcome: receipt.outcome,
        ...(exitCode === undefined ? {} : { exitCode }),
      });
    }).pipe(
      Effect.catchCause((cause) => {
        const primary = failureOutcomeFromCause(cause);
        let mapped = mapFailureCause(cause, wrapStorageFailure);
        if (
          primary.kind === "typed" &&
          primary.source === "elected" &&
          primary.error instanceof StateStoreError
        ) {
          const storageFailure = primary.error;
          mapped = mapDefectCause(mapped, (defect, role) =>
            role === undefined && defect === storageFailure ? wrapStorageFailure(storageFailure) : defect,
          );
        }
        return Effect.failCause(mapped);
      }),
    );
    switch (receipt.outcome) {
      case "complete":
        yield* persist;
        return true;
      case "fail":
        return yield* persist.pipe(
          Effect.as(true),
          Effect.catchCause((cause): Effect.Effect<boolean, BuildAppError> => {
            if (!cause.reasons.every(Cause.isFailReason)) return Effect.failCause(cause);
            return publishCommandWarnings([appBuildResultWarning(input, appStep, cause)], {
              events: input.events,
            }).pipe(Effect.as(false));
          }),
          Effect.catchCause((cause) => {
            // An already-failed body is merged by onExit; only a returned command failure needs a primary here.
            if (receipt.failure === undefined) return Effect.failCause(annotateFailureRole(cause, "cleanup"));
            const primary = new BuildPhaseFailedError({
              app: {
                kind: isScratchPlan(input.plan) ? "scratch" : "user",
                id: input.plan.id,
                root: input.plan.root,
              },
              phase: "app",
              failures: [receipt.failure],
              message: `App build failed: step ${step.id} failed and its result could not be recorded.`,
              remediation:
                "Fix the failed build step and restore access to the build-results cache before rebuilding.",
            });
            return Effect.failCause(mergeFailure(Cause.fail(primary), cause, "cleanup"));
          }),
        );
      default:
        return receipt satisfies never;
    }
  });
  return {
    record,
    load: Effect.gen(function* () {
      const opened = yield* bucket;
      return { bucket: opened, entries: (yield* opened.get) ?? [] };
    }).pipe(mapFailures((cause) => buildResultsError(input.provider.id, cause))),
    markUsed: (entry: AppBuildResult) =>
      bucket.pipe(
        Effect.flatMap((opened) => markBuildResultUsed(opened, entry)),
        mapFailures((cause) => buildResultsError(input.provider.id, cause)),
      ),
  };
};
