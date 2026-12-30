import type { StartAppError } from "@lando/sdk/app";
import type {
  StateStoreError,
  WorkspaceAdmissionError,
  WorkspaceExportError,
  WorkspaceMachineError,
  WorkspaceNotFoundError,
  WorkspaceNotStartedError,
  WorkspaceRemoveRefusedError,
  WorkspaceRequestError,
  WorkspaceSourceError,
  WorkspaceUnavailableError,
  WorkspaceUncertainError,
  WorkspaceUseEndedError,
} from "@lando/sdk/errors";
import type { Effect, Scope } from "effect";
import type { WorkspaceIntent, WorkspaceScope } from "./intent.ts";
import type { ReplayedOwnerFailure, WorkspaceOwnerError } from "./owner-failure.ts";
import type {
  Activation,
  JournalEntry,
  RepositoryPin,
  TargetJournal,
  TargetWorkspace,
  WorkspaceStep,
  WorktreePin,
} from "./state.ts";

export type WorkspaceOrigin =
  | { readonly origin: "native"; readonly surface: "cli" | "mcp"; readonly repositoryRoot?: string }
  | { readonly origin: "ssh"; readonly installationId: string };

type WorkspaceControllerError =
  | StateStoreError
  | WorkspaceAdmissionError
  | WorkspaceExportError
  | WorkspaceMachineError
  | WorkspaceNotFoundError
  | WorkspaceNotStartedError
  | WorkspaceRemoveRefusedError
  | WorkspaceRequestError
  | WorkspaceSourceError
  | WorkspaceUnavailableError
  | WorkspaceUncertainError
  | WorkspaceUseEndedError;

export type WorkspaceCapabilityError = WorkspaceControllerError | WorkspaceOwnerError;
export type WorkspaceTargetError = WorkspaceCapabilityError | ReplayedOwnerFailure;
export type WorkspaceActivationError = WorkspaceCapabilityError | StartAppError;
export type WorkspaceMutationError = WorkspaceTargetError | WorkspaceActivationError;

export type WorkspaceUseKind = "run" | "exec" | "attach" | "fetch" | "preview";
export type WorkspaceSelection = Pick<WorkspaceIntent, "workspaceId" | "scope">;
export type Headroom = {
  readonly detectedCpus?: number;
  readonly detectedMemoryBytes?: number;
  readonly availableMemoryBytes?: number;
  readonly loadAverage1m?: number;
};

export type WorkspaceObservation =
  | { readonly runtime: "unknown" | "running" }
  | { readonly runtime: "stopped" | "absent"; readonly drained: boolean };
export type SourceProbe =
  | { readonly objects: "present" }
  | { readonly objects: "missing"; readonly have: readonly string[] };
export type TransferRequest = {
  readonly have: readonly string[];
  readonly maxBundleBytes: number;
  readonly stage: string;
};
export type BundleManifest = { readonly bytes: number; readonly sha256: string };
export type BundleReceiver = (
  request: TransferRequest,
) => Effect.Effect<BundleManifest, WorkspaceControllerError, Scope.Scope>;
export type RemovalGuard =
  | { readonly _tag: "Inspected"; readonly inspectionDigest: string }
  | { readonly _tag: "Absent"; readonly proofDigest: string };
export type CompletedStep =
  | { readonly step: "import" | "clear-staging" | "stop" | "destroy" | "prune" }
  | { readonly step: "worktree"; readonly worktree: WorktreePin }
  | { readonly step: "activate"; readonly activation: Activation & { readonly routes?: readonly string[] } };
export type StepEvidence =
  | { readonly outcome: "unknown" | "not-applied" }
  | { readonly outcome: "complete"; readonly completed: CompletedStep };

export type StepCommand<S extends WorkspaceStep> = {
  readonly entry: JournalEntry & { readonly step: S };
  readonly workspace: TargetWorkspace;
  readonly intent: WorkspaceIntent;
  readonly origin: WorkspaceOrigin;
  readonly requireWorkspaceTrust: boolean;
  readonly agentAllowed: boolean;
  readonly quarantine?: { readonly path: string };
  readonly removal?: RemovalGuard;
};

type Result<A, E = WorkspaceCapabilityError> = Effect.Effect<A, E, Scope.Scope>;
export type WorkspaceUseAuthorization = {
  /**
   * Re-read the exact direct or inherited approval record and digests that authorized this use.
   * Return false when that grant is no longer valid, or true if no grant was needed.
   * This check is read-only, does no Git work or repo locking, and outlives the authorization scope.
   */
  readonly check: Result<boolean>;
};

type StepOwner<S extends WorkspaceStep> = {
  /** `perform` returning success proves completion, not just dispatch. */
  readonly perform: (command: StepCommand<S>) => Result<CompletedStep>;
  /** Token-specific evidence; "not-applied" proves the step did not begin changing resources. */
  readonly evidence: (command: StepCommand<S>) => Result<StepEvidence>;
};

export interface WorkspaceGitCapability extends StepOwner<"import" | "clear-staging"> {
  // Import can use a verified commit already in the pinned repo, but must still prove its own staged ref.
  readonly repository: (canonicalRoot: string) => Result<RepositoryPin>;
  /** Verifies the pinned repository; on present objects also checks the commit tree for app plugins. */
  readonly probeSource: (repository: RepositoryPin, commit: string) => Result<SourceProbe>;
  /** Verifies object, ref, size, digest and app-plugin policy in quarantine; never writes the offered repo. */
  readonly quarantine: (input: {
    readonly repository: RepositoryPin;
    readonly intent: Extract<WorkspaceIntent, { method: "create" }>;
    readonly transfer: TransferRequest;
    readonly manifest: BundleManifest;
  }) => Result<{ readonly path: string }>;
  /** Inert inspection verifying the recorded worktree and common-directory pins. */
  readonly head: (workspace: TargetWorkspace) => Result<string>;
}

type LifecycleStep = "worktree" | "activate" | "stop" | "destroy" | "prune";

export interface WorkspaceLifecycleCapability extends Pick<StepOwner<LifecycleStep>, "evidence"> {
  readonly perform: {
    (command: StepCommand<"activate">): Result<CompletedStep, WorkspaceActivationError>;
    (command: StepCommand<Exclude<LifecycleStep, "activate">>): Result<CompletedStep>;
  };
  /**
   * Resolves a pending maintenance stop under the app root mutation lock. Verify the pinned app and
   * fence delayed effects before finishing any remaining shutdown or drain for the same token.
   * Return existing completion without repeating it, "not-applied" only if never started, or "unknown"
   * if the owner cannot safely fence or continue it. Record completion against this token.
   */
  readonly resolveMaintenanceStop: (command: StepCommand<"stop">) => Result<StepEvidence>;
  /** Read-only approval/agent gate when reusing an existing activation instead of calling activate. */
  readonly authorizeStart: (
    workspace: TargetWorkspace,
    policy: {
      readonly requireWorkspaceTrust: boolean;
      readonly agentAllowed: boolean;
    },
  ) => Result<void>;
  /** Prove runtime state for this exact workspace identity, or return "unknown". */
  readonly observe: (workspace: TargetWorkspace) => Result<WorkspaceObservation>;
  /**
   * Checks exact-root ownership, stopped/drained state and Git/preservation guards. No deletion.
   * If a checkpoint records or proves an applied destroy, refuse unless the destroyed resources
   * are still absent. The original guard cannot authorize pruning a recreated app.
   */
  readonly guardRemoval: (
    command: Omit<StepCommand<"destroy">, "entry"> & {
      readonly checkpoint?: TargetJournal;
    },
  ) => Result<RemovalGuard>;
  /** Authorizes dynamic use policy under the shared repository lock, even on an out-of-band start. */
  readonly authorizeUse: (
    workspace: TargetWorkspace,
    policy: {
      readonly kind: Exclude<WorkspaceUseKind, "fetch">;
      readonly requireWorkspaceTrust: boolean;
      readonly agentAllowed: boolean;
    },
  ) => Result<WorkspaceUseAuthorization>;
}

export type WorkspaceTargetCapabilities = {
  readonly git?: WorkspaceGitCapability;
  readonly lifecycle?: WorkspaceLifecycleCapability;
  readonly sampleHeadroom?: Effect.Effect<Headroom, WorkspaceControllerError>;
  /** Only required for create with a named sandbox. */
  readonly resolveAgent?: (repository: RepositoryPin, sandbox: string) => Result<void>;
};

export type ScopeAccess = {
  readonly origin: WorkspaceOrigin;
  readonly scope: WorkspaceScope;
};
