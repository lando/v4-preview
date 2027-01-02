import { Schema } from "effect";
import { WorkspaceCpus, type WorkspaceIntent } from "./intent.ts";
import { sameScope } from "./selectors.ts";
import type { TargetState, TargetWorkspace, targetWorkspaceTransitions } from "./state.ts";
import { consistentTargetIdentity } from "./target-identity.ts";
import type { TargetJournal } from "./target-request-schema.ts";

type CurrentJournal = { readonly method: WorkspaceIntent["method"]; readonly journal: TargetJournal };
type WorkspaceEdges = typeof targetWorkspaceTransitions.edges;

const consistentWorkspace = (
  item: TargetWorkspace,
  current: CurrentJournal | undefined,
  edges: WorkspaceEdges,
) => {
  if (!Schema.is(WorkspaceCpus)(item.claim.cpus)) return false;
  if (item.projectAccess !== undefined && (item.checkout === undefined || item.scope.offer !== undefined))
    return false;
  if (
    item.expiryStop !== undefined &&
    (item.state !== "running" ||
      item.expiryStop.generation !== item.generation ||
      item.expiryStop.expiresAtMs !== item.expiresAtMs)
  )
    return false;
  if ((item.state === "running" || item.state === "creating" || item.state === "starting") && !item.held)
    return false;
  if ((item.state === "stopped" || item.state === "removing") && item.held) return false;
  if (
    item.removalStop !== undefined &&
    (item.state !== "partial" ||
      !item.held ||
      current?.method !== "remove" ||
      current.journal.state !== "checkpoint" ||
      item.removalStop.generation !== item.generation ||
      item.removalStop.requestId !== item.currentRequest)
  )
    return false;
  if (item.state === "running" || item.state === "stopped") return current === undefined;
  if (current === undefined) return false;
  const { method, journal } = current;
  const expectedPhase = journal.state === "checkpoint" ? "partial" : edges[method].to;
  if (item.state !== expectedPhase) return false;
  // A create starts with no prior pins or activation. A later start can retain its previous activation.
  const activated = journal.completed.includes("activate");
  if (method === "create") {
    if (journal.completed.includes("checkout") !== (item.checkout !== undefined)) return false;
    if (activated !== (item.activation !== undefined)) return false;
  }
  return !activated || item.activation?.enforcement === item.claim.enforcement;
};

export const consistentTargetState = (state: TargetState, edges: WorkspaceEdges) => {
  const workspaces = new Map(state.workspaces.map((item) => [item.id, item]));
  const tombstones = new Map(state.tombstones.map((item) => [item.id, item]));
  const ownerIds = new Set([...workspaces.keys(), ...tombstones.keys()].map((id) => id.toLowerCase()));
  if (ownerIds.size !== state.workspaces.length + state.tombstones.length) return false;
  const current = new Map<string, CurrentJournal>();
  const scopedRequests = new Set<string>();
  const completedRemovals = new Set<string>();
  const retiredOwners = new Set<string>();
  for (const { intent, result } of state.requests) {
    const id = intent.workspaceId;
    const { installationId, projectId, offer } = intent.scope;
    scopedRequests.add(
      JSON.stringify([installationId, projectId, offer?.label, offer?.generation, intent.requestId]),
    );
    if (result.state !== "settled") {
      const item = workspaces.get(id);
      if (item?.currentRequest === intent.requestId && item.generation === result.generation) {
        if (current.has(id)) return false;
        current.set(id, { method: intent.method, journal: result });
      } else if (result.state === "in-flight") return false;
    }
    const tombstone = tombstones.get(id);
    if (intent.method === "remove" && result.state === "settled" && result.verdict === "succeeded") {
      if (
        !tombstone ||
        tombstone.completingRequest !== intent.requestId ||
        !sameScope(tombstone.completingScope, intent.scope)
      )
        return false;
      completedRemovals.add(id);
    }
    // Admission records the owner; host-native retirement can have a different request scope.
    if (
      tombstone &&
      intent.method === "create" &&
      (result.state !== "settled" || result.verdict !== "refused")
    ) {
      if (!sameScope(tombstone.scope, intent.scope)) return false;
      retiredOwners.add(id);
    }
  }
  return (
    completedRemovals.size === tombstones.size &&
    retiredOwners.size === tombstones.size &&
    scopedRequests.size === state.requests.length &&
    new Set(state.offers.map((offer) => offer.label)).size === state.offers.length &&
    consistentTargetIdentity(state, workspaces) &&
    state.workspaces.every((item) => consistentWorkspace(item, current.get(item.id), edges))
  );
};
