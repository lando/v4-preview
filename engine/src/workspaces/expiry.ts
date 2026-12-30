import { Effect, Option } from "effect";
import type { WorkspaceLifecycleCapability, WorkspaceObservation } from "./capabilities.ts";
import type { TargetBucket } from "./journal.ts";
import { markPreflightEvidence } from "./preflight-evidence.ts";
import type { TargetState, TargetWorkspace } from "./state.ts";
import { maintainStop } from "./stop-maintenance.ts";
import type { TargetLocks } from "./target-locks.ts";

export type Reconciliation = {
  readonly bucket: TargetBucket;
  readonly locks: TargetLocks;
  readonly lifecycle: WorkspaceLifecycleCapability;
  readonly mode?: "sibling";
};

export const expiryDue = (workspace: TargetWorkspace, now: number) =>
  workspace.expiryStop !== undefined ||
  (workspace.state === "running" && workspace.expiresAtMs !== undefined && workspace.expiresAtMs <= now);

type ExpiryTarget = {
  readonly workspace: TargetWorkspace;
  readonly installationId: TargetState["installationId"];
};
type ExpiryContext = Pick<Reconciliation, "bucket" | "lifecycle">;
const unknown = { runtime: "unknown" } as const;
const pending = (observation: WorkspaceObservation = unknown) =>
  ({ outcome: "expiry-pending", warning: true, observation }) as const;

/** Called only after the repository lock is held; pre-lock observations do not settle expiry. */
export const reconcileExpiryLocked = Effect.fnUntraced(function* (
  context: ExpiryContext,
  { workspace, installationId }: ExpiryTarget,
) {
  if (workspace.expiresAtMs === undefined) return pending();
  const probe = yield* Effect.result(
    Effect.scoped(context.lifecycle.observe(workspace)).pipe(Effect.timeoutOption("5 seconds")),
  );
  const observation = probe._tag === "Success" ? (Option.getOrUndefined(probe.success) ?? unknown) : unknown;
  if (observation.runtime === "unknown" && workspace.expiryStop === undefined) {
    return { outcome: "expiry-unobserved", warning: true, observation } as const;
  }
  if (probe._tag === "Success" && Option.isNone(probe.success)) return pending();
  const stop = yield* Effect.result(
    maintainStop(
      context,
      { workspace, purpose: { kind: "expiry", expiresAtMs: workspace.expiresAtMs, installationId } },
      observation,
    ),
  );
  return stop._tag === "Success" && stop.success !== undefined
    ? ({ outcome: "expiry-settled", warning: probe._tag === "Failure", observation: stop.success } as const)
    : pending(observation);
}, markPreflightEvidence);

export const reconcileExpiry = Effect.fnUntraced(function* (context: Reconciliation, target: ExpiryTarget) {
  const commonDir = target.workspace.repository.commonDir;
  const work = reconcileExpiryLocked(context, target);
  if (context.mode === "sibling") {
    const locked = yield* context.locks.tryRepositoryRead(commonDir, work);
    return Option.isSome(locked) ? yield* locked.value : pending();
  }
  return yield* context.locks.repository(commonDir, "shared", work);
});
