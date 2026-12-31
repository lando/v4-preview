import type { GitWorktreePin } from "@lando/git/worktree-pin";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import type { Headroom, ScopeAccess, WorkspaceOrigin } from "./capabilities.ts";
import { capacity, requestedClaim } from "./capacity.ts";
import { type WorkspaceIntent, intentDigest } from "./intent.ts";
import { gone } from "./removal-authority.ts";
import {
  allowedScope,
  currentRequestIn,
  offerIn,
  requestIn,
  sameOffer,
  sameScope,
  workspaceIn,
} from "./selectors.ts";
import type {
  TargetFailure,
  TargetJournal,
  TargetOffer,
  TargetRequest,
  TargetState,
  TargetWorkspace,
} from "./state.ts";

export type CreatePreparation = { readonly repository: GitWorktreePin } & (
  | { readonly source: "recorded" | "present" }
  | { readonly source: "quarantined"; readonly quarantine: { readonly path: string } }
);

export const denied = (
  denial: NonNullable<Extract<TargetFailure, { tag: "machine" }>["denial"]>,
): TargetFailure => ({ tag: "machine", reason: "denied", denial });
export const invalidState = { tag: "request", reason: "invalid-state" } as const;
export { gone };

const stale = { tag: "request", reason: "stale" } as const;

export const authorize = (
  state: TargetState | null,
  input: ScopeAccess & {
    readonly retirement: boolean;
    readonly permission?: "agent" | "preview" | "host-session";
  },
): TargetFailure | undefined => {
  if (input.origin.origin === "native") return undefined;
  if (input.origin.installationId !== input.scope.installationId) return denied("unknown-workspace");
  const offer = state === null ? undefined : offerIn(state, input.scope.offer);
  if (offer === undefined) {
    return denied(
      state?.offers.some((row) => row.label === input.scope.offer?.label) ? "stale-offer" : "not-offered",
    );
  }
  if (!input.retirement && offer.state === "revoked") return denied("revoked");
  if (input.permission !== undefined && !offer.allow.includes(input.permission))
    return denied("not-permitted");
  return undefined;
};

export type AdmissionInput = {
  readonly intent: WorkspaceIntent;
  readonly origin: WorkspaceOrigin;
  readonly digest: string;
  /** Ignored entries the person agreed to delete, relative to the workspace folder. Never frozen or stored. */
  readonly confirmedIgnored?: readonly string[];
};
export type Lookup =
  | { readonly _tag: "Failed"; readonly failure: TargetFailure; readonly workspace?: never }
  | { readonly _tag: "Failed"; readonly failure: typeof stale; readonly workspace: TargetWorkspace }
  | ({ readonly _tag: "Replay"; readonly value: WorkspaceReceipt } & (
      | { readonly verdict: "succeeded" | "refreshed" }
      | { readonly verdict: "refused" | "failed"; readonly failure: TargetFailure }
    ))
  | { readonly _tag: "New"; readonly workspace?: TargetWorkspace }
  | { readonly _tag: "Resume"; readonly workspace: TargetWorkspace; readonly journal: TargetJournal };

export type AdmissionResult =
  | Extract<Lookup, { _tag: "Failed" | "Replay" }>
  | {
      readonly _tag: "Work";
      readonly workspace: TargetWorkspace;
      readonly journal: TargetJournal;
      readonly warnings: readonly string[];
    };

const mutationDenial = (
  state: TargetState,
  { intent, origin }: AdmissionInput,
  workspace?: TargetWorkspace,
) =>
  authorize(state, {
    origin,
    scope: intent.scope,
    retirement: intent.method === "stop" || intent.method === "remove",
    ...((intent.method === "create" && intent.agent !== undefined) ||
    (intent.method === "start" && workspace?.sandbox !== undefined)
      ? { permission: "agent" }
      : {}),
  });

/** Settled replay never consults the current offer or a mutable host observation. */
export const lookup = (state: TargetState, input: AdmissionInput): Lookup => {
  const { intent, origin } = input;
  const access = { origin, scope: intent.scope };
  if (
    origin.origin === "ssh" &&
    (origin.installationId !== intent.scope.installationId || intent.scope.offer === undefined)
  )
    return { _tag: "Failed", failure: denied("unknown-workspace") };
  if (intent.machine.installationId !== state.installationId) {
    return { _tag: "Failed", failure: { tag: "machine", reason: "installation-mismatch" } };
  }
  const workspace = workspaceIn(state, intent.workspaceId);
  const tombstone = state.tombstones.find((item) => item.id === intent.workspaceId);
  const subject = workspace ?? tombstone;
  if (
    subject &&
    !allowedScope(access, subject.scope, intent.method === "stop" || intent.method === "remove")
  ) {
    return { _tag: "Failed", failure: denied("unknown-workspace") };
  }
  const known = requestIn(state, intent.scope, intent.requestId);
  if (known && known.digest !== input.digest) {
    return { _tag: "Failed", failure: { tag: "request", reason: "intent-changed" } };
  }
  if (
    tombstone &&
    (tombstone.completingRequest !== intent.requestId || !sameScope(tombstone.completingScope, intent.scope))
  ) {
    return { _tag: "Failed", failure: gone };
  }
  if (known?.result.state === "settled")
    return { _tag: "Replay", ...known.result, value: known.result.receipt };
  if (tombstone) return { _tag: "Failed", failure: gone };
  if (intent.method === "create" && !workspace) {
    // Admission repeats lookup under the bucket lock; paths still use the owner's original spelling.
    const folded = intent.workspaceId.toLowerCase();
    const aliases = ({ id }: { readonly id: string }) => id.toLowerCase() === folded;
    const owner = state.workspaces.find(aliases) ?? state.tombstones.find(aliases);
    if (owner)
      return {
        _tag: "Failed",
        failure: allowedScope(access, owner.scope, false)
          ? { tag: "machine", reason: "protocol" }
          : denied("unknown-workspace"),
      };
  }
  if (known && workspace) {
    if (workspace.generation !== known.result.generation || workspace.currentRequest !== intent.requestId) {
      // The scoped fence verdict survives revocation; workspace details still need read authority.
      return authorize(state, { ...access, retirement: true })
        ? { _tag: "Failed", failure: stale }
        : { _tag: "Failed", failure: stale, workspace };
    }
    return { _tag: "Resume", workspace, journal: known.result };
  }
  return { _tag: "New", ...(workspace === undefined ? {} : { workspace }) };
};

type PendingLookup = Extract<Lookup, { _tag: "New" | "Resume" }>;
type AdmissionPhase = "transfer" | "quiesce-removal" | "admit";

export const needsClaim = (intent: WorkspaceIntent, found: PendingLookup, phase: AdmissionPhase) =>
  (intent.method === "create" || intent.method === "start") &&
  !found.workspace?.held &&
  (found._tag === "New" || phase === "admit");

export const precheckEligibility = (
  state: TargetState,
  input: AdmissionInput,
  { found, phase }: { readonly found: PendingLookup; readonly phase: AdmissionPhase },
): TargetFailure | undefined => {
  const { intent, origin } = input;
  const workspace = found.workspace;
  const failure = mutationDenial(state, input, workspace);
  if (failure) return failure;
  if (input.confirmedIgnored !== undefined && origin.origin === "ssh") {
    return { tag: "remove", reason: "not-host" };
  }
  if (found._tag === "Resume") {
    return intent.method === "remove" && found.workspace.held && phase !== "quiesce-removal"
      ? { tag: "remove", reason: "not-stopped" }
      : undefined;
  }
  if (intent.method === "create") {
    if (workspace) return { tag: "request", reason: "name-in-use" };
    if (state.workspaces.some((item) => sameScope(item.scope, intent.scope) && item.name === intent.name)) {
      return { tag: "request", reason: "name-in-use" };
    }
    const offer = origin.origin === "ssh" ? offerIn(state, intent.scope.offer) : undefined;
    if (
      offer &&
      state.workspaces.filter((item) => sameOffer(item.scope.offer, offer)).length >= offer.maxWorkspaces
    ) {
      return { tag: "admission", reason: "quota" };
    }
    return undefined;
  }
  if (!workspace)
    return origin.origin === "ssh" ? denied("unknown-workspace") : { tag: "not-found", reason: "unknown" };
  if (workspace.generation !== intent.generation || workspace.name !== intent.name) return stale;
  // Superseding a removal would discard the only current evidence of deletion.
  if (currentRequestIn(state, workspace)?.intent.method === "remove") return invalidState;
  switch (intent.method) {
    case "start":
      if (workspace.state === "running") return undefined;
      return (workspace.state === "stopped" || workspace.state === "partial") &&
        workspace.checkout !== undefined
        ? undefined
        : invalidState;
    case "stop":
      return workspace.state === "stopped" || workspace.state === "running" || workspace.state === "partial"
        ? undefined
        : invalidState;
    case "remove":
      if (workspace.held || workspace.state === "running") return { tag: "remove", reason: "not-stopped" };
      return workspace.state === "stopped" || workspace.state === "partial" ? undefined : invalidState;
  }
};

export const precheck = (
  state: TargetState,
  input: AdmissionInput,
  found: PendingLookup,
  sample: Headroom,
  phase: AdmissionPhase,
): TargetFailure | undefined => {
  const failure = precheckEligibility(state, input, { found, phase });
  if (failure !== undefined || !needsClaim(input.intent, found, phase)) return failure;
  const claim = found.workspace?.claim ?? requestedClaim(state, input.intent, sample);
  return capacity(state, sample, claim, found.workspace?.id);
};

export const save = (
  state: TargetState,
  request: TargetRequest,
  workspace?: TargetWorkspace,
): TargetState => ({
  ...state,
  requests: [
    ...state.requests.filter(
      (row) =>
        row.intent.requestId !== request.intent.requestId ||
        !sameScope(row.intent.scope, request.intent.scope),
    ),
    request,
  ],
  workspaces:
    workspace === undefined
      ? state.workspaces
      : [...state.workspaces.filter((row) => row.id !== workspace.id), workspace],
});

export const makeInput = (
  origin: WorkspaceOrigin,
  intent: WorkspaceIntent,
  confirmedIgnored?: readonly string[],
): AdmissionInput => ({
  origin,
  intent,
  digest: intentDigest(intent),
  ...(confirmedIgnored === undefined ? {} : { confirmedIgnored }),
});

export const offerPolicy = (offer: TargetOffer | undefined, origin: WorkspaceOrigin) => ({
  requireWorkspaceTrust: offer?.requireWorkspaceTrust ?? false,
  agentAllowed: origin.origin === "native" || (offer?.allow.includes("agent") ?? false),
});
