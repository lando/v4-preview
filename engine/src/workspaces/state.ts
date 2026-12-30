import { randomUUID } from "node:crypto";
import { HostAliasName, WorkspaceClaim } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import {
  WorkspaceBytes,
  WorkspaceCommit,
  WorkspaceCpus,
  WorkspaceGeneration,
  WorkspaceId,
  WorkspaceIdentifier,
  WorkspaceMemory,
  WorkspaceOfferKey,
  WorkspaceScope,
  WorkspaceTransferBytes,
} from "./intent.ts";
import { workspaceLedgerSchema } from "./ledger-schema.ts";
import { consistentTargetState } from "./target-consistency.ts";
import { TargetRequest } from "./target-request-schema.ts";

export type {
  JournalEntry,
  RecordedInfo,
  RecordedReceipt,
  TargetFailure,
  TargetJournal,
  TargetRequest,
} from "./target-request-schema.ts";
export { targetRequestTransitions } from "./target-request-schema.ts";
export type { WorkspaceStep } from "./target-workflow.ts";

export const WorkspaceResources = Schema.Struct({ cpus: WorkspaceCpus, memoryBytes: WorkspaceMemory });
export type WorkspaceResources = typeof WorkspaceResources.Type;
export const RepositoryPin = Schema.Struct({
  root: Schema.NonEmptyString,
  directoryIdentity: Schema.NonEmptyString,
  commonDir: Schema.NonEmptyString,
});
export type RepositoryPin = typeof RepositoryPin.Type;
export const WorktreePin = Schema.Struct({
  root: Schema.NonEmptyString,
  directoryIdentity: Schema.NonEmptyString,
  gitDir: Schema.NonEmptyString,
  registrationIdentity: Schema.NonEmptyString,
  branch: Schema.String.check(Schema.isPattern(/^lando\/workspace\/[a-z0-9][a-z0-9-]+$/u)),
});
export type WorktreePin = typeof WorktreePin.Type;

const Access = Schema.Literals(["agent", "preview", "host-session"]);
const OfferState = Schema.Literals(["active", "revoked"]);
export const TargetOffer = Schema.Struct({
  ...WorkspaceOfferKey.fields,
  state: OfferState,
  repository: RepositoryPin,
  maxWorkspaces: WorkspaceBytes,
  maxTransferBytes: WorkspaceTransferBytes,
  requireWorkspaceTrust: Schema.Boolean,
  allow: Schema.Array(Access),
});
export type TargetOffer = typeof TargetOffer.Type;
export const targetOfferTransitions = defineTransitions<typeof OfferState.Type | "absent">()({
  publish: { from: ["absent"], to: "active" },
  revoke: { from: ["active"], to: "revoked", settledIn: ["revoked"] },
  retire: { from: ["revoked"], to: "absent", settledIn: ["absent"] },
});

const Phase = Schema.Literals([
  "creating",
  "starting",
  "stopping",
  "removing",
  "running",
  "stopped",
  "partial",
]);
export const targetWorkspaceTransitions = defineTransitions<typeof Phase.Type | "absent">()({
  create: { from: ["absent", "partial"], to: "creating" },
  start: { from: ["stopped", "partial"], to: "starting" },
  refresh: { from: ["running"] },
  stop: { from: ["running", "stopped", "partial"], to: "stopping" },
  remove: { from: ["stopped", "partial"], to: "removing" },
  completeStart: { from: ["creating", "starting"], to: "running" },
  completeStop: { from: ["creating", "starting", "stopping", "removing", "running"], to: "stopped" },
  completeRemove: { from: ["removing"], to: "absent" },
  abandon: { from: ["creating", "starting", "stopping", "removing"], to: "partial" },
  adopt: { from: ["stopped"], to: "running" },
  accountPartial: { from: ["partial"] },
  maintainExpiry: { from: ["running"] },
  journal: { from: ["creating", "starting", "stopping", "removing"] },
});

export const Activation = Schema.Struct({
  enforcement: Schema.Literals(["per-container", "advisory"]),
  trust: Schema.Literals(["none-required", "workspace-approved", "inherited"]),
  services: Schema.Array(HostAliasName),
});
export type Activation = typeof Activation.Type;
const StopPhase = Schema.Literals(["pending", "confirmed"]);
const stopFields = { generation: WorkspaceGeneration, token: WorkspaceIdentifier, phase: StopPhase };
export const targetStopTransitions = defineTransitions<typeof StopPhase.Type | "absent">()({
  prepare: { from: ["absent"], to: "pending" },
  rotate: { from: ["confirmed"], to: "pending" },
  retryUnapplied: { from: [], settledIn: ["pending"] },
  confirm: { from: ["pending"], to: "confirmed" },
  settle: { from: ["absent", "confirmed"], to: "absent" },
  settleProven: { from: ["pending"], to: "absent" },
});
const TargetWorkspace = Schema.Struct({
  id: WorkspaceId,
  scope: WorkspaceScope,
  name: WorkspaceIdentifier,
  machine: WorkspaceIdentifier,
  repository: RepositoryPin,
  worktree: Schema.optionalKey(WorktreePin),
  commit: WorkspaceCommit,
  sandbox: Schema.optionalKey(HostAliasName),
  claim: WorkspaceClaim,
  held: Schema.Boolean,
  state: Phase,
  reason: Schema.optionalKey(WorkspaceIdentifier),
  generation: WorkspaceGeneration,
  currentRequest: WorkspaceIdentifier,
  ttlMs: Schema.optionalKey(WorkspaceBytes),
  expiresAtMs: Schema.optionalKey(Schema.Int),
  expiryStop: Schema.optionalKey(
    Schema.Struct({
      ...stopFields,
      expiresAtMs: Schema.Int,
    }),
  ),
  removalStop: Schema.optionalKey(Schema.Struct({ ...stopFields, requestId: WorkspaceIdentifier })),
  activation: Schema.optionalKey(Activation),
  updatedAt: Schema.String,
});
export type TargetWorkspace = typeof TargetWorkspace.Type;

const Tombstone = Schema.Struct({
  id: WorkspaceId,
  scope: WorkspaceScope,
  completingRequest: WorkspaceIdentifier,
  completingScope: WorkspaceScope,
});
const TargetStateWire = Schema.Struct({
  installationId: WorkspaceIdentifier,
  budget: Schema.optionalKey(WorkspaceResources),
  offers: Schema.Array(TargetOffer),
  workspaces: Schema.Array(TargetWorkspace),
  requests: Schema.Array(TargetRequest),
  tombstones: Schema.Array(Tombstone),
});
export type TargetState = typeof TargetStateWire.Type;
export const TargetState = workspaceLedgerSchema(
  TargetStateWire,
  (state) => consistentTargetState(state, targetWorkspaceTransitions.edges),
  "a workspace target with consistent records, journals, and removal tombstones",
);
export const WORKSPACE_TARGET_VERSION = 1;
export const openWorkspaceTarget = Effect.gen(function* () {
  const store = yield* StateStore;
  return yield* store.open({
    root: "userData",
    namespace: "workspaces",
    key: "target.json",
    schema: TargetState,
    version: WORKSPACE_TARGET_VERSION,
    mode: 0o600,
    lock: "advisory",
    onCorrupt: "fail",
    onVersionMismatch: "fail",
    onNewerVersion: "fail",
  });
});

export const initialTargetState = (): TargetState => ({
  installationId: randomUUID(),
  workspaces: [],
  requests: [],
  offers: [],
  tombstones: [],
});

export const workspaceInstallationId = Effect.gen(function* () {
  const bucket = yield* openWorkspaceTarget;
  return yield* bucket.mutate((current) => {
    if (current) return Effect.succeed({ _tag: "Keep", result: current.installationId });
    const value = initialTargetState();
    return Effect.succeed({ _tag: "Set", value, result: value.installationId });
  });
});
