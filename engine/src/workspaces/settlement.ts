import { Clock, Effect } from "effect";
import { save } from "./admission.ts";
import type { WorkspaceObservation } from "./capabilities.ts";
import { settledClaim } from "./capacity.ts";
import { type TargetBucket, changeInFlight, journalInvariant, move, requestEdge } from "./journal.ts";
import { info, iso, receipt, recoveryAccess } from "./receipts.ts";
import { currentRequestIn, offerIn, sameOffer } from "./selectors.ts";
import {
  type TargetFailure,
  type TargetRequest,
  type TargetState,
  type TargetWorkspace,
  targetOfferTransitions,
  targetWorkspaceTransitions,
} from "./state.ts";

export const stopped = (observation: WorkspaceObservation) =>
  observation.runtime === "stopped" || observation.runtime === "absent";
export const quiesced = (observation: WorkspaceObservation) =>
  (observation.runtime === "stopped" || observation.runtime === "absent") && observation.drained;

const observedClaim = (
  workspace: TargetWorkspace,
  observation: WorkspaceObservation,
  requiresDrain: boolean,
) =>
  observation.runtime === "running" ||
  (workspace.held && !(requiresDrain ? quiesced(observation) : stopped(observation)));

/** What the running app's own plan says replaces what the last start recorded. */
export const withObservedLimits = (
  workspace: TargetWorkspace,
  observation: WorkspaceObservation,
): TargetWorkspace => {
  const claim =
    observation.runtime === "running" ? settledClaim(workspace.claim, observation.limits) : undefined;
  if (claim === undefined) return workspace;
  const { activation } = workspace;
  return {
    ...workspace,
    claim,
    ...(activation === undefined ? {} : { activation: { ...activation, enforcement: claim.enforcement } }),
  };
};

export const observedReconciliation = (
  workspace: TargetWorkspace,
  observation: WorkspaceObservation,
  request: TargetRequest | undefined,
) => {
  if (workspace.expiryStop !== undefined || workspace.removalStop !== undefined)
    return { held: true, operation: undefined };
  // A stopped observation alone does not release an unfinished stop or removal.
  const method = request?.intent.method;
  const held = observedClaim(workspace, observation, method === "stop" || method === "remove");
  const operation =
    request?.result.state === "in-flight"
      ? "abandon"
      : workspace.state === "running" && !held
        ? "completeStop"
        : workspace.state === "stopped" && held
          ? "adopt"
          : workspace.state === "partial" && workspace.held !== held
            ? "accountPartial"
            : undefined;
  return { held, operation } as const;
};

export const retireOffer = (state: TargetState, key: TargetWorkspace["scope"]["offer"]): TargetState => {
  const offer = offerIn(state, key);
  if (offer === undefined || state.workspaces.some((item) => sameOffer(item.scope.offer, key))) return state;
  const edge = targetOfferTransitions.step("retire", offer.state);
  return edge._tag === "Advance"
    ? { ...state, offers: state.offers.filter((item) => !sameOffer(item, key)) }
    : state;
};

export const clearExpiry = (workspace: TargetWorkspace): TargetWorkspace => {
  const { expiresAtMs: _expiry, expiryStop: _stop, ...stable } = workspace;
  return stable;
};

export const refreshExpiry = (workspace: TargetWorkspace, now: number): TargetWorkspace =>
  workspace.ttlMs === undefined
    ? clearExpiry(workspace)
    : { ...workspace, expiresAtMs: now + workspace.ttlMs };

export const finish = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  item: TargetWorkspace,
  input: {
    readonly warnings: readonly string[];
    readonly failure?: TargetFailure;
    readonly checkpoint?: { readonly observation: WorkspaceObservation };
  },
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* changeInFlight(bucket, item, ({ state, workspace, request, journal }) =>
    Effect.gen(function* () {
      const { method } = request.intent;
      const { failure, checkpoint } = input;
      if (checkpoint !== undefined) {
        yield* requestEdge("checkpoint", journal.state);
        const result = { ...journal, state: "checkpoint" } as const;
        const updated = {
          ...(yield* move(workspace, "abandon")),
          held: observedClaim(workspace, checkpoint.observation, method === "stop"),
          updatedAt: iso(now),
        };
        return {
          _tag: "Set",
          value: save(state, { ...request, result }, updated),
          result: receipt(request.intent, {
            workspace: info(updated, { now }),
            journal: result,
            warnings: input.warnings,
            access: recoveryAccess(state, request.intent),
          }),
        };
      }
      yield* requestEdge("settle", journal.state);
      if (method === "remove" && failure === undefined) {
        const edge = targetWorkspaceTransitions.step("completeRemove", workspace.state);
        if (edge._tag !== "Advance") return yield* journalInvariant();
        const value = receipt(request.intent, {
          workspace: info(clearExpiry({ ...workspace, updatedAt: iso(now) }), { now }),
          completed: journal.completed,
          warnings: input.warnings,
        });
        const next = save(
          {
            ...state,
            workspaces: state.workspaces.filter((row) => row.id !== workspace.id),
            tombstones: [
              ...state.tombstones,
              {
                id: workspace.id,
                scope: workspace.scope,
                completingRequest: request.intent.requestId,
                completingScope: request.intent.scope,
              },
            ],
          },
          {
            ...request,
            result: { state: "settled", verdict: "succeeded", receipt: value },
          },
        );
        return { _tag: "Set", value: retireOffer(next, workspace.scope.offer), result: value };
      }
      const running = failure === undefined && (method === "create" || method === "start");
      const { reason: _reason, ...advanced } = yield* move(
        workspace,
        running ? "completeStart" : "completeStop",
      );
      const next = {
        ...advanced,
        updatedAt: iso(now),
        held: running,
        ...(failure === undefined ? {} : { reason: failure.reason }),
      };
      const updated = running ? refreshExpiry(next, now) : clearExpiry(next);
      const value = receipt(request.intent, {
        workspace: info(updated, { now }),
        completed: journal.completed,
        warnings: input.warnings,
      });
      const settled = { state: "settled", receipt: value } as const;
      const result =
        failure === undefined
          ? ({ ...settled, verdict: "succeeded" } as const)
          : ({ ...settled, verdict: "failed", failure } as const);
      return { _tag: "Set", value: save(state, { ...request, result }, updated), result: value };
    }),
  );
});

export const reconcileRecord = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  expected: TargetWorkspace,
  observation: WorkspaceObservation,
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* bucket.mutate((state) =>
    Effect.gen(function* () {
      const workspace = state?.workspaces.find((item) => item.id === expected.id);
      if (!state || !workspace || workspace.generation !== expected.generation)
        return { _tag: "Keep", result: undefined };
      const request = currentRequestIn(state, workspace);
      const { held, operation } = observedReconciliation(workspace, observation, request);
      if (request?.result.state === "in-flight") {
        yield* requestEdge("checkpoint", "in-flight");
        return {
          _tag: "Set",
          value: save(
            state,
            { ...request, result: { ...request.result, state: "checkpoint" } },
            {
              ...withObservedLimits(yield* move(workspace, "abandon"), observation),
              held,
              updatedAt: iso(now),
            },
          ),
          result: undefined,
        };
      }
      if (operation === undefined) return { _tag: "Keep", result: undefined };
      const moved = yield* move(workspace, operation);
      const next = operation === "adopt" ? (({ reason: _reason, ...rest }) => rest)(moved) : moved;
      const updated = {
        ...withObservedLimits(
          operation === "adopt"
            ? refreshExpiry(next, now)
            : operation === "completeStop"
              ? clearExpiry(next)
              : next,
          observation,
        ),
        held,
        updatedAt: iso(now),
      };
      return {
        _tag: "Set",
        value: {
          ...state,
          workspaces: state.workspaces.map((item) => (item.id === updated.id ? updated : item)),
        },
        result: undefined,
      };
    }),
  );
});
