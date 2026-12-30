import {
  annotateFailureRole,
  annotateWorkspaceReceipt,
  failureOutcomeFromCause,
  mapDefectCause,
  mergeFailure,
} from "@lando/sdk/command-result";
import { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Schema, Scope } from "effect";
import { hasTypedReceipt } from "./owner-failure.ts";

const replaceDefectReceipt = (defect: unknown, receipt: WorkspaceReceipt): unknown => {
  if (!hasTypedReceipt(defect)) return defect;
  // Keep the original diagnostic class and fields, without modifying the owner's error.
  return Object.create(Object.getPrototypeOf(defect), {
    ...Object.getOwnPropertyDescriptors(defect),
    context: { value: { ...defect.context, receipt }, enumerable: true },
  });
};

export const scopedMutationReceipt = <E, R>(
  body: Effect.Effect<WorkspaceReceipt, E, R>,
  recoverReceipt: (cause: Cause.Cause<E>) => Effect.Effect<WorkspaceReceipt>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const result = yield* Effect.exit(restore(body.pipe(Scope.provide(scope))));
      const closed = yield* Effect.exit(Scope.close(scope, result));
      if (Exit.isSuccess(closed)) return yield* result;

      // Only the controller's outcome before scope teardown may supply progress.
      let value: WorkspaceReceipt;
      if (Exit.isSuccess(result)) {
        value = result.value;
      } else {
        const { workspaceReceipt, error } = failureOutcomeFromCause(result.cause);
        const typed = hasTypedReceipt(error) ? error.context.receipt : undefined;
        const confirmed = workspaceReceipt ?? (Schema.is(WorkspaceReceipt)(typed) ? typed : undefined);
        if (confirmed === undefined) {
          const combined = mergeFailure(result.cause, closed.cause, "cleanup");
          if (Cause.hasInterruptsOnly(combined)) return yield* Effect.failCause(combined);
          value = yield* recoverReceipt(combined);
        } else {
          value = confirmed;
        }
      }
      const cleanup = mapDefectCause(closed.cause, (defect) => replaceDefectReceipt(defect, value));
      const cause = Exit.isSuccess(result)
        ? annotateFailureRole(cleanup, "cleanup")
        : mergeFailure(result.cause, cleanup, "cleanup");
      return yield* Effect.failCause(annotateWorkspaceReceipt(cause, value));
    }),
  );
