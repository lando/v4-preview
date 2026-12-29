import {
  FailureRoleAnnotation,
  mapFailureCause,
  mergeFailure,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Context, Effect, Exit } from "effect";
import { type AdmissionInput, type Lookup, lookup, precheck } from "./admission.ts";
import type {
  StepCommand,
  WorkspaceActivationError,
  WorkspaceLifecycleCapability,
  WorkspaceTargetError,
} from "./capabilities.ts";
import type { WorkspaceIntent } from "./intent.ts";
import { type TargetBucket, journalInvariant } from "./journal.ts";
import {
  ReplayedOwnerFailure,
  failWithOwnerReceipt,
  hasTypedReceipt,
  primaryWorkspaceFailure,
  receiptFromOwnerCause,
} from "./owner-failure.ts";
import { failedPreflightEvidence, markPreflightEvidence } from "./preflight-evidence.ts";
import {
  failureError,
  isControllerObservation,
  receipt,
  recordable,
  recoveryActions,
  uncertain,
} from "./receipts.ts";
import { quiesced } from "./settlement.ts";
import type { TargetWorkspace } from "./state.ts";
import { maintainStop } from "./stop-maintenance.ts";
import { scopedMutationReceipt } from "./target-finalization.ts";
import type { TargetLocks } from "./target-locks.ts";
import { getState, recordRefusal, respond, unavailabilityReceipt } from "./target-response.ts";
import {
  hasStateStoreFailure,
  presentWorkspaceFailure,
  primaryPreflightFailure,
  workspaceDiagnostic,
} from "./work-failure.ts";

const reportPreflightCause = (cause: Cause.Cause<WorkspaceTargetError>, value: WorkspaceReceipt) => {
  const reason = primaryFailureReason(cause);
  const primary = primaryWorkspaceFailure(cause);
  const error = primary instanceof ReplayedOwnerFailure ? undefined : workspaceDiagnostic(primary);
  if (reason === undefined || error === undefined) return failWithOwnerReceipt(cause, value);
  const updated = presentWorkspaceFailure(error, value);
  if (updated === undefined) return failWithOwnerReceipt(cause, value);
  const primaryRole = Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation);
  return failWithOwnerReceipt(
    mapFailureCause(cause, (original, role) =>
      original === error && role === primaryRole ? updated : original,
    ),
    value,
  );
};

const rejectPreflight = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  input: AdmissionInput,
  {
    cause,
    found,
    warnings,
  }: {
    readonly cause: Cause.Cause<WorkspaceTargetError>;
    readonly found: Extract<Lookup, { _tag: "New" | "Resume" }>;
    readonly warnings: readonly string[];
  },
) {
  const primary = primaryWorkspaceFailure(cause);
  if (primary instanceof ReplayedOwnerFailure || (primary !== undefined && isControllerObservation(primary)))
    return yield* Effect.failCause(cause);
  const error = primaryPreflightFailure(cause);
  const failure =
    error === undefined || error instanceof ReplayedOwnerFailure ? undefined : recordable(error);
  const refusal =
    error?._tag === "WorkspaceUnavailableError"
      ? unavailabilityReceipt(bucket, input, warnings)
      : failure === undefined
        ? undefined
        : recordRefusal(bucket, input, { failure, warnings });
  if (refusal === undefined) {
    const typed = hasTypedReceipt(primary);
    if (!typed && receiptFromOwnerCause(cause) === undefined) return yield* Effect.failCause(cause);
    const pending = pendingPreflightReceipt(cause, input, found);
    if (pending === undefined) return yield* Effect.failCause(cause);
    return typed ? yield* reportPreflightCause(cause, pending) : yield* failWithOwnerReceipt(cause, pending);
  }
  const answer = yield* refusal.pipe(
    Effect.catchCause((storage) => {
      if (!hasStateStoreFailure(storage)) return Effect.failCause(storage);
      const reported = mergeFailure(cause, storage, "cleanup");
      const pending = pendingPreflightReceipt(reported, input, found);
      return pending === undefined ? Effect.failCause(reported) : reportPreflightCause(reported, pending);
    }),
  );
  return answer.kind === "live"
    ? yield* reportPreflightCause(cause, answer.value)
    : yield* respond(answer.result, input);
});

export type PreflightEvidence = Lookup | "unread" | undefined;

/** Use only the confirmed prefix of a matching lookup, not an unconfirmed refusal or admission write. */
const pendingPreflightReceipt = <E extends { readonly _tag: string }>(
  cause: Cause.Cause<E>,
  input: AdmissionInput,
  found: PreflightEvidence,
) => {
  if (
    (found === "unread" ? !hasStateStoreFailure(cause) : found?._tag !== "Resume" && found?._tag !== "New") ||
    Cause.hasInterruptsOnly(cause)
  )
    return undefined;
  const { intent } = input;
  return found !== "unread" && found?._tag === "Resume"
    ? receipt(intent, { journal: found.journal, access: "inspect" })
    : { ...receipt(intent), delivery: "unknown" as const, next: recoveryActions(intent, "inspect") };
};

export const makePreflightFailures = (bucket: TargetBucket, input: AdmissionInput) => ({
  scope: <E extends { readonly _tag: string }, R>(
    body: Effect.Effect<WorkspaceReceipt, E, R>,
    found: () => PreflightEvidence,
  ) =>
    scopedMutationReceipt(body, (cause) =>
      Effect.gen(function* () {
        let evidence = found();
        if (evidence === undefined) {
          // Work took over; inspect its committed progress while the workspace lock is still held.
          const read = yield* Effect.exit(bucket.get);
          if (Exit.isSuccess(read) && read.value !== null) evidence = lookup(read.value, input);
        }
        if (evidence !== "unread" && evidence?._tag === "Replay") return evidence.value;
        return (
          pendingPreflightReceipt(cause, input, evidence) ?? {
            ...receipt(input.intent),
            delivery: "unknown",
            next: recoveryActions(input.intent, "inspect"),
          }
        );
      }),
    ),
  reject:
    (found: Extract<Lookup, { _tag: "New" | "Resume" }>, warnings: readonly string[]) =>
    (cause: Cause.Cause<WorkspaceTargetError>) =>
      failedPreflightEvidence(cause)
        ? Effect.failCause(cause)
        : rejectPreflight(bucket, input, { cause, found, warnings }),
  report: (
    cause: Cause.Cause<WorkspaceActivationError | ReplayedOwnerFailure>,
    found: PreflightEvidence,
    warnings: readonly string[],
  ) => {
    const pending = pendingPreflightReceipt(cause, input, found);
    if (pending === undefined) return Effect.failCause(cause);
    if (failedPreflightEvidence(cause)) {
      const value = warnings.length === 0 ? pending : { ...pending, warnings };
      const diagnosed = mapFailureCause(cause, (error) => {
        const diagnostic = error instanceof ReplayedOwnerFailure ? undefined : workspaceDiagnostic(error);
        return diagnostic?.context?.receipt === undefined
          ? error
          : (presentWorkspaceFailure(diagnostic, value) ?? error);
      });
      return failWithOwnerReceipt(diagnosed, value);
    }
    return receiptFromOwnerCause(cause) !== undefined || hasTypedReceipt(primaryWorkspaceFailure(cause))
      ? Effect.failCause(cause)
      : failWithOwnerReceipt(cause, pending);
  },
});

type RemovalInput = AdmissionInput & { readonly intent: Extract<WorkspaceIntent, { method: "remove" }> };
type Resume = Extract<Lookup, { _tag: "Resume" }>;
type RemovalResume = { readonly input: RemovalInput; readonly found: Resume };

const observeRemoval = (lifecycle: WorkspaceLifecycleCapability, workspace: TargetWorkspace) =>
  Effect.scoped(Effect.suspend(() => lifecycle.observe(workspace))).pipe(markPreflightEvidence);

export const removalCheckpoint = (input: AdmissionInput, found: Lookup): RemovalResume | undefined =>
  input.intent.method === "remove" && found._tag === "Resume" && found.journal.state === "checkpoint"
    ? { input: { ...input, intent: input.intent }, found }
    : undefined;

export const restoreRemovalQuiescence = Effect.fnUntraced(function* (
  { input, found }: RemovalResume,
  context: Pick<StepCommand<"stop">, "requireWorkspaceTrust" | "agentAllowed"> & {
    readonly lifecycle: WorkspaceLifecycleCapability;
    readonly bucket: TargetBucket;
    readonly warnings: readonly string[];
  },
) {
  const { lifecycle, bucket, warnings, ...policy } = context;
  const state = yield* getState(bucket, input);
  const failure = precheck(state, input, found, {}, "quiesce-removal");
  if (failure !== undefined) return yield* failureError(failure);
  const { workspace } = found;
  const observed = yield* observeRemoval(lifecycle, workspace);
  const recovered = yield* maintainStop(
    { bucket, lifecycle },
    { workspace, purpose: { kind: "remove", input, policy } },
    observed,
  );
  if (recovered === undefined)
    return yield* uncertain(receipt(input.intent, { journal: found.journal, warnings }));
  const refreshed = lookup(yield* getState(bucket, input), input);
  if (refreshed._tag !== "Resume") return yield* journalInvariant();
  return refreshed;
});

export const prepareExisting = Effect.fnUntraced(function* (
  input: AdmissionInput,
  found: Extract<Lookup, { _tag: "New" | "Resume" }>,
  context: {
    readonly lifecycle: WorkspaceLifecycleCapability;
    readonly locks: TargetLocks;
    readonly requireWorkspaceTrust: boolean;
    readonly agentAllowed: boolean;
  },
) {
  const { workspace } = found;
  const { intent, origin } = input;
  const { lifecycle } = context;
  const journal = found._tag === "Resume" ? found.journal : undefined;
  if (
    workspace !== undefined &&
    ((intent.method === "start" && workspace.state === "running") ||
      journal?.pending?.step === "activate" ||
      journal?.completed.includes("activate"))
  ) {
    const approval = lifecycle.authorizeStart(workspace, context);
    if (intent.method === "create") {
      yield* context.locks.repository(workspace.repository.commonDir, "shared", approval);
    } else {
      yield* approval;
    }
  }
  if (intent.method !== "remove") return undefined;
  if (workspace === undefined) return yield* journalInvariant();
  const observed = yield* observeRemoval(lifecycle, workspace);
  if (!quiesced(observed)) {
    return yield* failureError({ tag: "remove", reason: "not-stopped" });
  }
  return yield* lifecycle.guardRemoval({
    requireWorkspaceTrust: context.requireWorkspaceTrust,
    agentAllowed: context.agentAllowed,
    workspace,
    origin,
    intent,
    ...(journal === undefined ? {} : { checkpoint: journal }),
  });
});
