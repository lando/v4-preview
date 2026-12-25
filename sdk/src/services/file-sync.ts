import { Context, type Effect, type Option, type Scope, type Stream } from "effect";

import type { FileSyncDriftError, FileSyncStartError, FileSyncStopError } from "../errors/index.ts";
import type {
  AppPlanBase,
  AppRef,
  FileSyncDisposalPhase,
  FileSyncEngineCapabilities,
  FileSyncEventChunk,
  FileSyncSessionFilter,
  FileSyncSessionInfo,
  FileSyncSessionRef,
  FileSyncSessionSpec,
  FileSyncSetupOptions,
  PreparedFileSyncTarget,
} from "../schema/index.ts";

export type FileSyncError = FileSyncStartError | FileSyncDriftError | FileSyncStopError;

/**
 * FileSyncEngineShape — lifecycle surface every `FileSyncEngine` plugin
 * implements.
 *
 * Engines are session-stateful: one session per accelerated `MountPlan`
 * per started app. Ephemeral `createSession` acquisitions finalize with
 * their scope. Engines with process-persistent sessions keep successful
 * sessions across handle closure. Durable lifecycle engines retain history on
 * failed starts; other persistent engines pause their post-apply leases.
 */
export interface FileSyncEngineShape {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: FileSyncEngineCapabilities;
  /** Existing sessions survive process exit and must not be tied to an AppHandle scope. */
  readonly sessionsPersistAcrossProcesses?: boolean;

  /**
   * Optional durable app lifecycle. Engines with process-persistent sessions
   * use this to keep a drained app restartable and to retain disposal
   * receipts until provider cleanup has succeeded. Each operation's legal
   * phases are declared once in `fileSyncDisposalTransitions`
   * (`@lando/sdk/schema`); `planFileSyncDisposal` lists what remains to reach
   * `completed` from a phase.
   */
  readonly appLifecycle?: {
    readonly invalidateDrain: (app: AppRef) => Effect.Effect<void, FileSyncStartError>;
    readonly drain: (app: AppRef) => Effect.Effect<void, FileSyncStopError>;
    readonly dispose: (app: AppRef) => Effect.Effect<void, FileSyncStopError>;
    readonly completeDisposal: (app: AppRef) => Effect.Effect<void, FileSyncStopError>;
    readonly forgetDisposal?: (app: AppRef) => Effect.Effect<void, FileSyncStopError>;
    readonly disposalPhase: (app: AppRef) => Effect.Effect<FileSyncDisposalPhase, FileSyncStopError>;
  };

  /**
   * Optional app-scoped handoff after the provider's complete prepared target
   * set has been validated. Binding may inspect the host but must not mutate
   * external or durable resources; prepared targets survive failure or interruption
   * for the next start to resume. Return a separate engine without mutating this
   * shared service; only the returned engine may create this app's sessions.
   * Its boundApp must identify the requested app, including its canonical root.
   */
  readonly bindPreparedTargets?: (
    plan: AppPlanBase,
    targets: ReadonlyArray<PreparedFileSyncTarget>,
  ) => Effect.Effect<FileSyncEngineShape & { readonly boundApp: AppRef }, FileSyncStartError>;

  readonly isAvailable: Effect.Effect<boolean, FileSyncError>;
  readonly setup: (options: FileSyncSetupOptions) => Effect.Effect<void, FileSyncError, Scope.Scope>;

  readonly createSession: (
    spec: FileSyncSessionSpec,
  ) => Effect.Effect<FileSyncSessionRef, FileSyncError, Scope.Scope>;
  /** Re-establish a missing session from retained synchronization history; never create without history. Returns None when no history survives. */
  readonly recoverSession?: (
    spec: FileSyncSessionSpec,
  ) => Effect.Effect<Option.Option<FileSyncSessionRef>, FileSyncError, Scope.Scope>;
  readonly pauseSession: (ref: FileSyncSessionRef) => Effect.Effect<void, FileSyncError>;
  readonly resumeSession: (ref: FileSyncSessionRef) => Effect.Effect<void, FileSyncError>;
  /** Block until all pending changes reach the session target or fail. */
  readonly flushSession: (ref: FileSyncSessionRef) => Effect.Effect<void, FileSyncError>;
  readonly terminateSession: (ref: FileSyncSessionRef) => Effect.Effect<void, FileSyncError>;

  readonly listSessions: (
    filter: FileSyncSessionFilter,
  ) => Effect.Effect<ReadonlyArray<FileSyncSessionInfo>, FileSyncError>;
  readonly streamEvents: (ref: FileSyncSessionRef) => Stream.Stream<FileSyncEventChunk, FileSyncError>;
}

/**
 * FileSyncEngine — pluggable accelerated bind-mount engine. Ordinary binds
 * and the reserved passthrough policy create no engine sessions. Engines are
 * selected by contribution metadata or the global engine override.
 */
// The recursive bound-engine result makes the inline form fail with TS2310/TS2506.
export class FileSyncEngine extends Context.Service<FileSyncEngine, FileSyncEngineShape>()(
  "@lando/core/FileSyncEngine",
) {}
