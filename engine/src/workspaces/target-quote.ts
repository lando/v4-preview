import { mapFailures } from "@lando/sdk/command-result";
import { WorkspaceHeadroom, WorkspacePlacement } from "@lando/sdk/schema";
import { Clock, Effect, Schema } from "effect";
import { authorize, lookup, makeInput, precheck } from "./admission.ts";
import type { WorkspaceOrigin } from "./capabilities.ts";
import { budgetFor, claimed, effectiveAvailableMemory, exceedsBudget, requestedClaim } from "./capacity.ts";
import { expiryDue } from "./expiry.ts";
import { WorkspaceIntent } from "./intent.ts";
import { failureError, unavailable } from "./receipts.ts";
import { probeWorkspace } from "./reconcile.ts";
import { guardRemovalAuthority } from "./removal-authority.ts";
import { currentRequestIn, workspaceIn } from "./selectors.ts";
import { observedReconciliation, quiesced } from "./settlement.ts";
import { type TargetState, type TargetWorkspace, initialTargetState } from "./state.ts";
import type { TargetContext } from "./target-reads.ts";

/** Soonest future expiry timestamp (ms) among held running workspaces in `state`, excluding `excludeId`. */
export const soonestExpiryMs = (
  state: TargetState | null,
  now: number,
  excludeId?: string,
): number | undefined => {
  if (state === null) return undefined;
  let soonest: number | undefined;
  for (const workspace of state.workspaces) {
    if (workspace.id === excludeId || !workspace.held || workspace.state !== "running") continue;
    const expiresAtMs = workspace.expiresAtMs;
    if (expiresAtMs === undefined || expiresAtMs <= now) continue;
    if (soonest === undefined || expiresAtMs < soonest) soonest = expiresAtMs;
  }
  return soonest;
};

const simulateSiblingReconciliation = Effect.fnUntraced(function* (
  context: TargetContext,
  state: TargetState,
  excludeId: string,
  now: number,
) {
  const lifecycle = context.capabilities.lifecycle;
  if (lifecycle === undefined) return yield* unavailable();
  const adjustments = yield* Effect.forEach(state.workspaces, (workspace) =>
    Effect.gen(function* () {
      const unchanged = { current: workspace, released: false, expiresRunning: false };
      if (workspace.id === excludeId) return unchanged;
      const uses = yield* context.locks.transients.counts(workspace.id);
      if (Object.values(uses).some((count) => typeof count === "number" && count > 0)) return unchanged;
      if (yield* context.locks.reconciliationContended(workspace.id)) return unchanged;
      const { observation } = yield* probeWorkspace(lifecycle, workspace, "bounded").pipe(
        guardRemovalAuthority,
      );
      const { held, operation } = observedReconciliation(
        workspace,
        observation,
        currentRequestIn(state, workspace),
      );
      const expiryRequired = expiryDue(workspace, now);
      const expiryStop = workspace.expiryStop;
      const expiresRunning = expiryRequired && expiryStop === undefined && observation.runtime === "running";
      // An outstanding token needs owner evidence, which a quote never asks for.
      const releasesExpiry = expiryStop?.phase !== "pending" && quiesced(observation);
      const released = workspace.held && (expiryRequired ? expiresRunning || releasesExpiry : !held);
      const adopted = !workspace.held && held;
      const abandonedWithClaim = operation === "abandon" && held;
      if (
        (!adopted && !released && !abandonedWithClaim) ||
        (yield* context.locks.reconciliationContended(workspace.id))
      ) {
        return unchanged;
      }
      const current: TargetWorkspace =
        adopted || abandonedWithClaim
          ? {
              ...workspace,
              held: true,
              state: operation === "adopt" ? "running" : "partial",
            }
          : workspace;
      return { current, released, expiresRunning };
    }),
  );
  return {
    adjustments,
    nextExpiryMs: soonestExpiryMs(state, now, excludeId),
  };
});

export type StartCapacityQuote =
  | { readonly ready: true }
  | {
      readonly ready: false;
      readonly reason: "over-budget" | "host-pressure";
      readonly nextExpiryMs?: number;
    };

/**
 * Read-only capacity and headroom probe for starting an existing workspace, sharing the exact
 * sibling-reconciliation simulation used by `target.quote`.
 */
export const makeTargetQuoteStart =
  (context: TargetContext) =>
  (workspaceId: string): Effect.Effect<StartCapacityQuote, never, never> =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* context.bucket.get;
        if (state === null) return { ready: true } as const;
        const subject = workspaceIn(state, workspaceId);
        if (
          subject === undefined ||
          subject.held ||
          subject.state === "running" ||
          (subject.state !== "stopped" && subject.state !== "partial")
        )
          return { ready: true } as const;
        const { sampleHeadroom, lifecycle } = context.capabilities;
        if (sampleHeadroom === undefined || lifecycle === undefined) return { ready: true } as const;
        const sample = yield* sampleHeadroom.pipe(guardRemovalAuthority);
        const budget = budgetFor(state, sample);
        if (budget === undefined) return { ready: true } as const;
        const now = yield* Clock.currentTimeMillis;
        const { adjustments, nextExpiryMs } = yield* simulateSiblingReconciliation(
          context,
          state,
          subject.id,
          now,
        );
        const others = adjustments.filter(({ current }) => current.id !== subject.id);
        const remaining = others.map(({ current, released }) =>
          released ? { ...current, held: false } : current,
        );
        const reclaimedRunning = claimed(
          adjustments.filter((row) => row.released && row.expiresRunning).map(({ current }) => current),
        );
        const overBudget = exceedsBudget(remaining, budget, subject.claim);
        if (overBudget) {
          return {
            ready: false,
            reason: "over-budget",
            ...(nextExpiryMs === undefined ? {} : { nextExpiryMs }),
          } as const;
        }
        const afterReconcile = effectiveAvailableMemory(remaining, sample);
        if (
          afterReconcile !== undefined &&
          afterReconcile + reclaimedRunning.memoryBytes < subject.claim.memoryBytes
        ) {
          return {
            ready: false,
            reason: "host-pressure",
            ...(nextExpiryMs === undefined ? {} : { nextExpiryMs }),
          } as const;
        }
        return { ready: true } as const;
      }),
    ).pipe(
      // On any read/probe error, dispatch so the real mutation reports the authoritative error.
      Effect.catch(() => Effect.succeed({ ready: true } as const)),
    );

export const makeTargetQuote =
  (context: TargetContext) => (input: { readonly origin: WorkspaceOrigin; readonly intent: unknown }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const intent = yield* Schema.decodeUnknownEffect(WorkspaceIntent)(input.intent, {
          onExcessProperty: "error",
        }).pipe(mapFailures(() => failureError({ tag: "machine", reason: "protocol" })));
        if (intent.method !== "create")
          return yield* failureError({ tag: "request", reason: "invalid-state" });
        const persisted = yield* context.bucket.get;
        const failure = authorize(persisted, {
          origin: input.origin,
          scope: intent.scope,
          retirement: false,
          ...(intent.agent === undefined ? {} : { permission: "agent" }),
        });
        if (failure) return yield* failureError(failure);
        const state = persisted ?? { ...initialTargetState(), installationId: intent.machine.installationId };
        const command = makeInput(input.origin, intent);
        const found = lookup(state, command);
        if (found._tag === "Failed") return yield* failureError(found.failure);
        if (found._tag === "Replay") return yield* failureError({ tag: "request", reason: "invalid-state" });
        const { sampleHeadroom, lifecycle } = context.capabilities;
        if (sampleHeadroom === undefined || lifecycle === undefined) return yield* unavailable();
        const sample = yield* sampleHeadroom.pipe(guardRemovalAuthority);
        const budget = budgetFor(state, sample);
        const requested = requestedClaim(state, intent, sample);
        const mode = input.origin.origin === "native" ? "local" : "named";
        if (budget === undefined || requested === undefined) {
          const placement: WorkspacePlacement = {
            mode,
            candidates: [
              {
                machine: intent.machine.alias,
                verdict: "refused",
                reason: "budget-unknown",
                claimed: claimed(state.workspaces),
                ...(Schema.is(WorkspaceHeadroom)(sample) ? { headroom: sample } : {}),
              },
            ],
          };
          return placement;
        }
        const now = yield* Clock.currentTimeMillis;
        const { adjustments } = yield* simulateSiblingReconciliation(context, state, intent.workspaceId, now);
        const current = { ...state, workspaces: adjustments.map((row) => row.current) };
        const currentFailure = precheck(current, command, found, sample, "admit");
        const reclaim = adjustments.filter((row) => row.released);
        const others = adjustments.filter(({ current }) => current.id !== intent.workspaceId);
        const remaining = others.map(({ current, released }) =>
          released ? { ...current, held: false } : current,
        );
        const reclaimedRunning = claimed(
          reclaim.filter((row) => row.expiresRunning).map(({ current }) => current),
        );
        const effective = effectiveAvailableMemory(
          others.map(({ current }) => current),
          sample,
        );
        const afterReconcile = effectiveAvailableMemory(remaining, sample);
        const canReconcile =
          currentFailure?.tag === "admission" &&
          (currentFailure.reason === "host-pressure" || currentFailure.reason === "over-budget") &&
          !exceedsBudget(remaining, budget, requested) &&
          (afterReconcile === undefined ||
            afterReconcile + reclaimedRunning.memoryBytes >= requested.memoryBytes);
        return yield* Schema.decodeUnknownEffect(WorkspacePlacement)({
          mode,
          candidates: [
            {
              machine: intent.machine.alias,
              verdict:
                currentFailure === undefined ? "fits" : canReconcile ? "fits-after-reconcile" : "refused",
              reason: currentFailure?.reason ?? "first-fit",
              budget,
              claimed: claimed(current.workspaces),
              reclaimable: claimed(reclaim.map(({ current }) => current)),
              requested: { cpus: requested.cpus, memoryBytes: requested.memoryBytes },
              headroom: {
                ...sample,
                ...(effective === undefined ? {} : { effectiveAvailableMemoryBytes: effective }),
              },
            },
          ],
        }).pipe(mapFailures(() => failureError({ tag: "admission", reason: "budget-unknown" })));
      }),
    );
