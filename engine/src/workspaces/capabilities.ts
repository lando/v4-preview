import type { GitRepositoryError } from "@lando/git/repository-error";
import type { GitWorktreePin } from "@lando/git/worktree-pin";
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
import type { DestroyAppError } from "../operations/destroy.ts";
import type { StopAppError } from "../operations/stop.ts";
import type { WorkspaceIntent, WorkspaceScope } from "./intent.ts";
import type { ReplayedOwnerFailure, WorkspaceOwnerError } from "./owner-failure.ts";
import type { Activation, JournalEntry, TargetJournal, TargetWorkspace, WorkspaceStep } from "./state.ts";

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

export type WorkspaceCapabilityError =
  | WorkspaceControllerError
  | WorkspaceOwnerError
  | StopAppError
  | DestroyAppError;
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

/** What the plan an app runs from says about its workspace's limits. */
export type LimitEvidence = { readonly provider: string; readonly applied: boolean };
export type WorkspaceObservation =
  | { readonly runtime: "unknown" }
  | { readonly runtime: "running"; readonly limits?: LimitEvidence }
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
/** "Absent": no folder at the path is this workspace. Whatever else is there is left alone. */
export type RemovalGuard =
  | { readonly _tag: "Inspected"; readonly inspectionDigest: string }
  | { readonly _tag: "Absent" };
export type CompletedStep =
  | { readonly step: "stop" | "destroy" | "prune" }
  | ({ readonly step: "checkout"; readonly checkout: GitWorktreePin } & Pick<
      TargetWorkspace,
      "projectAccess"
    >)
  | {
      readonly step: "activate";
      readonly activation: Omit<Activation, "enforcement"> & {
        readonly routes?: readonly string[];
        /** Required when the claim has limits. */
        readonly limits?: LimitEvidence;
      };
    };
export type StopEvidence =
  | { readonly outcome: "unknown" | "not-applied" }
  | { readonly outcome: "complete"; readonly completed: CompletedStep };
/**
 * "not-applied": the step never began. "incomplete": no previous attempt still runs, and running
 * the named step again can finish it.
 */
export type StepEvidence =
  | StopEvidence
  | { readonly outcome: "incomplete"; readonly step: "activate" | "stop" | "destroy" | "prune" };

export type StepCommand<S extends WorkspaceStep> = {
  readonly entry: JournalEntry & { readonly step: S };
  readonly workspace: TargetWorkspace;
  readonly intent: WorkspaceIntent;
  readonly origin: WorkspaceOrigin;
  readonly requireWorkspaceTrust: boolean;
  readonly agentAllowed: boolean;
  readonly quarantine?: { readonly path: string };
  readonly removal?: RemovalGuard;
  /** Ignored entries the person agreed to delete, nested Git repositories included, relative to the folder. */
  readonly confirmedIgnored?: readonly string[];
};

type Result<A, E = WorkspaceCapabilityError> = Effect.Effect<A, E, Scope.Scope>;
type ObserveWorkspace = (workspace: TargetWorkspace) => Result<WorkspaceObservation>;

export type WorkspaceUseAuthorization = {
  /**
   * Re-read the exact direct or inherited approval record and digests that authorized this use.
   * Return false when that grant is no longer valid, or true if no grant was needed.
   * This check is read-only, does no Git work, and outlives the authorization scope.
   */
  readonly check: Result<boolean>;
};

export interface WorkspaceGitCapability {
  readonly repository: (canonicalRoot: string) => Result<GitWorktreePin>;
  /**
   * Verifies the pinned repository. Refuses a shallow clone as `incomplete-history`, because `checkout`
   * would refuse it after the upload. On present objects also checks the commit tree for app plugins.
   */
  readonly probeSource: (repository: GitWorktreePin, commit: string) => Result<SourceProbe>;
  /** Verifies object, ref, size, digest and app-plugin policy in quarantine; never writes the offered repo. */
  readonly quarantine: (input: {
    readonly repository: GitWorktreePin;
    readonly intent: Extract<WorkspaceIntent, { method: "create" }>;
    readonly transfer: TransferRequest;
    readonly manifest: BundleManifest;
  }) => Result<{ readonly path: string }>;
  /** Reads the workspace's own HEAD, verifying its recorded pin. Takes no lock, waits for none, writes nothing. */
  readonly head: (
    workspace: TargetWorkspace,
  ) => Result<string, WorkspaceCapabilityError | GitRepositoryError>;
}

export interface WorkspaceLifecycleCapability {
  /**
   * Returning success proves completion, not just dispatch.
   *
   * - `checkout` creates the workspace's repository from the pinned repository, plus `quarantine` when
   *   given. The folder appears in one step, with the app's managed override in it, and records the
   *   workspace ID. Any other folder at the path is refused as `name-in-use` and left alone.
   * - `destroy` deletes the app's resources. Find them by the recorded workspace: its folder can be gone.
   * - `prune` deletes the workspace's folder, if it is there, and what an unfinished `checkout` left. It
   *   refuses as `recreated` while the app has resources again. It moves the folder to a hidden place in
   *   one rename and deletes it there, so a killed one never leaves half a workspace at the path.
   *
   * `destroy` and `prune` each hold the app root mutation lock from start to end. Under it they first
   * repeat the guard, and refuse as `changed` when it no longer gives `removal`.
   */
  readonly perform: {
    (command: StepCommand<"activate">): Result<CompletedStep, WorkspaceActivationError>;
    (command: StepCommand<Exclude<WorkspaceStep, "activate">>): Result<CompletedStep>;
  };
  /**
   * Token-specific evidence.
   *
   * - A `checkout` is complete when the folder at its path records this workspace, "not-applied" when
   *   nothing is there, and fails with its Git error when the folder cannot be verified. For any other
   *   folder, fail with `name-in-use`.
   * - An interrupted `destroy` or `prune` with something left to delete is "incomplete", never "unknown",
   *   once the app root mutation lock proves that nothing of it still runs. A `prune` is complete when no
   *   folder at the path is this workspace and nothing hidden is left.
   * - A `stop` may return "incomplete" once the app root mutation lock fences the previous attempt.
   *   This permits repeating the stop, including its events, but does not prove the app stopped.
   * - An `activate` may return "incomplete" once that lock fences the previous attempt and the
   *   workspace checkout still matches its pin. This permits repeating start and its events, but
   *   does not prove readiness, even if the app is running.
   */
  readonly evidence: (command: StepCommand<WorkspaceStep>) => Result<StepEvidence>;
  /**
   * Resolves a pending maintenance stop under the app root mutation lock. Verify the pinned app and
   * fence delayed effects before finishing any remaining shutdown or drain for the same token.
   * Return existing completion without repeating it, "not-applied" only if never started, or "unknown"
   * if the owner cannot safely fence or continue it. Record completion against this token.
   */
  readonly resolveMaintenanceStop: (command: StepCommand<"stop">) => Result<StopEvidence>;
  /**
   * Approval/agent gate when reusing an existing activation instead of calling activate. A running
   * workspace may ask about its TypeScript layers as activate does; a resume only checks.
   */
  readonly authorizeStart: (
    workspace: TargetWorkspace,
    policy: {
      readonly requireWorkspaceTrust: boolean;
      readonly agentAllowed: boolean;
    },
  ) => Result<void>;
  /** Prove runtime state for this exact workspace identity, or return "unknown". */
  readonly observe: ObserveWorkspace;
  /** Prepare one read-only snapshot for sibling hints. Never use it to authorize a state change. */
  readonly prepareSiblingHints?: Result<ObserveWorkspace>;
  /**
   * Checks exact-root ownership, stopped/drained state and Git/preservation guards. No deletion.
   * On the machine that holds the project, first bring the workspace's commits home as a fetch does,
   * under the workspace lock already held.
   *
   * The folder at the path is this workspace when it is the one in the checkout pin and it records the
   * workspace ID. Without a pin, because a create died before saving it, the ID alone decides.
   *
   * - The pinned folder without the ID, which a container can change, or the ID in another folder, such
   *   as a copy: refuse as `replaced`.
   * - Neither, or nothing there: "Absent". A folder that can't be read is a failure, never "Absent".
   * - The checkpoint has a completed `destroy` and the app has resources again: refuse as `recreated`.
   * - An ignored entry that `confirmedIgnored` lacks: refuse as `ignored`.
   *
   * Name what to act on in the refusal's `items`. The message can be replaced, and `items` go to SSH
   * clients too, so never put a host path in them.
   */
  readonly guardRemoval: (
    command: Omit<StepCommand<"destroy">, "entry"> & {
      readonly checkpoint?: TargetJournal;
    },
  ) => Result<RemovalGuard>;
  /** Authorizes dynamic use policy, even on an out-of-band start. */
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
  readonly resolveAgent?: (repository: GitWorktreePin, sandbox: string) => Result<void>;
};

export type ScopeAccess = {
  readonly origin: WorkspaceOrigin;
  readonly scope: WorkspaceScope;
};
