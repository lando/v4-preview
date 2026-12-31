import { Cause, Clock, Effect, Exit, Option } from "effect";
import type { AdmissionInput } from "./admission.ts";
import type { WorkspaceLifecycleCapability, WorkspaceObservation } from "./capabilities.ts";
import { type Reconciliation, expiryDue, reconcileExpiry } from "./expiry.ts";
import { markPreflightEvidence } from "./preflight-evidence.ts";
import { contention, receipt } from "./receipts.ts";
import { currentRequestIn, workspaceIn } from "./selectors.ts";
import { observedReconciliation, reconcileRecord } from "./settlement.ts";
import type { TargetState, TargetWorkspace } from "./state.ts";

const reconciliationDeadline = "5 seconds";

export const probeWorkspace = Effect.fnUntraced(function* (
  lifecycle: Pick<WorkspaceLifecycleCapability, "observe">,
  workspace: TargetWorkspace,
  mode: "bounded" | "unbounded" | "required",
) {
  const observe = Effect.scoped(lifecycle.observe(workspace));
  const probe = yield* Effect.exit(
    mode !== "unbounded"
      ? observe.pipe(Effect.timeoutOption(reconciliationDeadline), Effect.map(Option.getOrUndefined))
      : observe,
  );
  if (
    Exit.isFailure(probe) &&
    (mode === "required" || Cause.hasDies(probe.cause) || Cause.hasInterrupts(probe.cause))
  ) {
    return yield* Effect.failCause(probe.cause);
  }
  const observed = Exit.isSuccess(probe) ? probe.value : undefined;
  const observation: WorkspaceObservation = observed ?? { runtime: "unknown" };
  return {
    observation,
    warning: observed === undefined,
    timedOut: Exit.isSuccess(probe) && probe.value === undefined,
  };
});

export type StartCandidate = {
  readonly lifecycle: WorkspaceLifecycleCapability;
  readonly state: TargetState;
  readonly workspace: TargetWorkspace | undefined;
};

export const observeStartAdmission = Effect.fnUntraced(function* (
  start: StartCandidate | undefined,
  input: AdmissionInput,
) {
  if (input.intent.method !== "start" || start?.workspace?.state !== "running") return undefined;
  const { lifecycle, state, workspace } = start;
  if (expiryDue(workspace, yield* Clock.currentTimeMillis)) return undefined;
  // The workspace lock covers the probe; don't hold the installation-wide lock.
  const { observation } = yield* probeWorkspace(lifecycle, workspace, "required").pipe(markPreflightEvidence);
  const { id, generation } = workspace;
  if (observation.runtime === "running") return { id, generation, reason: "running" } as const;
  const request = currentRequestIn(state, workspace);
  return observedReconciliation(workspace, observation, request).operation === "completeStop"
    ? ({ id, generation, reason: "stopped", observation } as const)
    : undefined;
});

export type StartProof = NonNullable<Effect.Success<ReturnType<typeof observeStartAdmission>>>;

type StartSubject = {
  readonly workspace: TargetWorkspace;
  readonly installationId: TargetState["installationId"];
  readonly warnings: readonly string[];
};

export type StartRecheck = { readonly _tag: "StartRecheck" } & StartSubject &
  (
    | { readonly reason: "expiry" }
    | { readonly reason: "stopped"; readonly observation: WorkspaceObservation }
  );

export const startBusy = (input: AdmissionInput, warnings: readonly string[]) =>
  contention("busy", {
    ...receipt(input.intent, {
      warnings: warnings.includes("reconcile-failed") ? warnings : [...warnings, "reconcile-failed"],
    }),
    delivery: "unknown",
  });

export const settleExpiredStart = Effect.fnUntraced(function* (
  context: Pick<Reconciliation, "bucket" | "lifecycle">,
  input: AdmissionInput,
  expiring: StartSubject,
) {
  const result = yield* reconcileExpiry(context, expiring);
  if (result.outcome !== "expiry-settled") return yield* startBusy(input, expiring.warnings);
});

export const reconcileWorkspace = Effect.fnUntraced(function* (
  context: Reconciliation & { readonly bounded?: boolean },
  state: TargetState,
  workspace: TargetWorkspace,
) {
  const expired = () => reconcileExpiry(context, { workspace, installationId: state.installationId });
  if (expiryDue(workspace, yield* Clock.currentTimeMillis)) return yield* expired();
  const { observation, warning, timedOut } = yield* probeWorkspace(
    context.lifecycle,
    workspace,
    context.mode === "sibling" || context.bounded ? "bounded" : "unbounded",
  ).pipe(markPreflightEvidence);
  if (!timedOut && expiryDue(workspace, yield* Clock.currentTimeMillis)) {
    const result = yield* expired();
    return { ...result, warning: warning || result.warning };
  }
  // The exclusive lock proves abandonment; only the probe can prove the claim is free.
  const { operation } = observedReconciliation(workspace, observation, currentRequestIn(state, workspace));
  if (operation !== undefined) yield* reconcileRecord(context.bucket, workspace, observation);
  return {
    outcome: operation === undefined ? "unchanged" : "reconciled",
    warning,
    observation,
  } as const;
});

const reconcileSibling = Effect.fnUntraced(function* (
  context: Reconciliation & {
    readonly hint: (workspace: TargetWorkspace) => ReturnType<typeof probeWorkspace>;
  },
  snapshot: TargetState,
  item: TargetWorkspace,
) {
  if (yield* context.locks.reconciliationContended(item.id)) return false;
  const request = currentRequestIn(snapshot, item);
  let warning = false;
  if (request?.result.state !== "in-flight" && !expiryDue(item, yield* Clock.currentTimeMillis)) {
    const hint = yield* context.hint(item).pipe(markPreflightEvidence);
    if (hint.timedOut) return true;
    warning = hint.warning;
    if (
      observedReconciliation(item, hint.observation, request).operation === undefined &&
      !expiryDue(item, yield* Clock.currentTimeMillis)
    )
      return warning;
  }
  // Hints never authorize writes. Another owner may have changed both records while we probed.
  const locked = yield* context.locks.workspace(
    item.id,
    "exclusive",
    Effect.gen(function* () {
      const state = yield* context.bucket.get;
      const workspace = state && workspaceIn(state, item.id);
      return state && workspace
        ? yield* reconcileWorkspace({ ...context, mode: "sibling" }, state, workspace)
        : undefined;
    }),
  );
  const visited = Option.isSome(locked) ? yield* locked.value : undefined;
  return warning || visited?.warning === true;
});

export const reconcileOthers = Effect.fnUntraced(function* (context: Reconciliation, targetId: string) {
  const snapshot = yield* context.bucket.get;
  const warnings: string[] = [];
  const sweeping = yield* Effect.result(context.locks.transients.sweep);
  if (sweeping._tag === "Failure") warnings.push("transient-sweep-failed");
  if (!snapshot) return warnings;
  const { prepareSiblingHints } = context.lifecycle;
  const shared =
    prepareSiblingHints === undefined
      ? undefined
      : yield* Effect.cached(
          Effect.scoped(prepareSiblingHints).pipe(Effect.timeoutOption(reconciliationDeadline)),
        );
  const hint = (item: TargetWorkspace) =>
    shared === undefined
      ? probeWorkspace(context.lifecycle, item, "bounded")
      : Effect.flatMap(shared, (prepared) =>
          Option.isSome(prepared)
            ? probeWorkspace({ observe: prepared.value }, item, "bounded")
            : Effect.succeed({ observation: { runtime: "unknown" }, warning: true, timedOut: true } as const),
        );
  for (const item of snapshot.workspaces) {
    if (item.id === targetId) continue;
    const attempt = yield* Effect.exit(reconcileSibling({ ...context, hint }, snapshot, item));
    if (Exit.isFailure(attempt) && (Cause.hasDies(attempt.cause) || Cause.hasInterrupts(attempt.cause))) {
      return yield* Effect.failCause(attempt.cause);
    }
    if ((Exit.isFailure(attempt) || attempt.value) && !warnings.includes("reconcile-failed")) {
      warnings.push("reconcile-failed");
    }
  }
  return warnings;
});
