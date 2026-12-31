import type { ScopeAccess } from "./capabilities.ts";
import type { WorkspaceScope } from "./intent.ts";
import type { TargetState, TargetWorkspace } from "./state.ts";

export const sameOffer = (a: WorkspaceScope["offer"], b: WorkspaceScope["offer"]) =>
  a?.label === b?.label && a?.generation === b?.generation;
export const sameScope = (a: WorkspaceScope, b: WorkspaceScope) =>
  a.installationId === b.installationId && a.projectId === b.projectId && sameOffer(a.offer, b.offer);
export const workspaceIn = (state: TargetState, id: string) =>
  state.workspaces.find((item) => item.id === id);
export const offerIn = (state: TargetState, key: WorkspaceScope["offer"]) =>
  key === undefined ? undefined : state.offers.find((item) => sameOffer(item, key));
export const requestIn = (state: TargetState, scope: WorkspaceScope, id: string) =>
  state.requests.find((item) => item.intent.requestId === id && sameScope(item.intent.scope, scope));
export const currentRequestIn = (state: TargetState, item: TargetWorkspace) =>
  state.requests.find(
    (request) =>
      request.intent.workspaceId === item.id &&
      request.intent.requestId === item.currentRequest &&
      request.result.state !== "settled" &&
      request.result.generation === item.generation,
  );

/** A waiting stop can be newer than the removal that still owns this generation. */
export const activeRemovalId = (state: TargetState | null, workspaceId: string) => {
  const item = state && workspaceIn(state, workspaceId);
  const intent = state && item && currentRequestIn(state, item)?.intent;
  return intent?.method === "remove" ? intent.requestId : undefined;
};

export const allowedScope = (access: ScopeAccess, scope: WorkspaceScope, retirement: boolean) =>
  sameScope(access.scope, scope) ||
  (retirement && access.origin.origin === "native" && access.origin.surface === "cli");
