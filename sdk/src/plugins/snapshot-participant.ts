import type { Effect } from "effect";
import type {
  AppCheckpointConflictError,
  SqlRecoveryUnavailableError,
  SqlSeedSourceError,
} from "../errors/index.ts";
import type {
  AbsolutePath,
  AppPlanBase,
  ServiceName,
  SnapshotHandle,
  SnapshotInfo,
} from "../schema/index.ts";
import type {
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  ProviderError,
  RuntimeCwd,
  RuntimeProvider,
  RuntimeProviderRegistry,
  ServiceReadiness,
  ServiceRuntimeInfo,
  StateStore,
  UserAppResolver,
} from "../services/index.ts";

export type SnapshotParticipantStore = {
  readonly service: ServiceName;
  readonly store: string;
  readonly kind: "sql" | "sqlite";
  /** A named volume that backs this SQLite file, if any. Do not also archive it as generic data. */
  readonly backingStore?: string;
};

export type SnapshotParticipantTarget = {
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
  readonly store: string;
};

export type SnapshotParticipantRestore = SnapshotParticipantTarget & {
  readonly snapshot: SnapshotInfo;
  readonly seed: boolean;
  /** Server compatibility evidence only. The applied `plan` still owns every runtime and store operation. */
  readonly desiredPlan?: AppPlanBase;
};

export type SnapshotParticipantServices =
  | DataMover
  | EnvironmentValueResolver
  | EventService
  | PathsService
  | RuntimeCwd
  | RuntimeProvider
  | RuntimeProviderRegistry
  | ServiceReadiness
  | StateStore
  | UserAppResolver;

type ParticipantEffect<A> = Effect.Effect<A, SqlRecoveryUnavailableError, SnapshotParticipantServices>;
type CommitCapture = (onCommit: (handle: SnapshotHandle) => void) => ParticipantEffect<SnapshotHandle>;
type PrepareCapture = ParticipantEffect<CommitCapture>;
type RestoreAdmission =
  | { readonly kind: "seed" }
  | { readonly kind: "sql"; readonly runtime: ServiceRuntimeInfo; readonly prepareRecovery: PrepareCapture }
  | { readonly kind: "sqlite"; readonly prepareRecovery: PrepareCapture };

/** Database-specific checkpoint work under the caller's app and physical-store locks. */
export interface SnapshotParticipant {
  readonly stores: (plan: AppPlanBase) => Effect.Effect<readonly SnapshotParticipantStore[]>;
  /** Prepare a manual capture before suspension. Capture requires stopped holders and SQLite command locks. */
  readonly prepareCapture: (target: SnapshotParticipantTarget) => PrepareCapture;
  /** Serialize manual capture with Lando's SQLite commands without requiring writable mounts. */
  readonly withCaptureLocks: <A, E, R>(
    inputs: readonly SnapshotParticipantTarget[],
    body: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlRecoveryUnavailableError, R | SnapshotParticipantServices>;
  /** Bind suspension to the admitted server, including idle or absent states. A seed has no target runtime. */
  readonly validate: (input: SnapshotParticipantRestore) => ParticipantEffect<RestoreAdmission>;
  /** Hold each SQLite writer lock across both recovery capture and its replacement. */
  readonly withRestoreLocks: <A, E, R>(
    inputs: readonly SnapshotParticipantRestore[],
    body: Effect.Effect<A, E, R>,
    captureRecovery?: boolean,
  ) => Effect.Effect<A, E | SqlRecoveryUnavailableError, R | SnapshotParticipantServices>;
  /**
   * Holders are stopped or not yet scheduled for a seed.
   * After staging and local checks, run `verifyQuiet` to recheck the whole suspended group.
   * Only then record any migration and run `beforeCommit` immediately before live data may change.
   * Call `onCommit` synchronously once publication is proven, before cleanup.
   */
  readonly restore: (
    input: SnapshotParticipantRestore & {
      readonly verifyQuiet: Effect.Effect<void, AppCheckpointConflictError | ProviderError>;
      readonly beforeCommit: Effect.Effect<void>;
      readonly onCommit: () => void;
    },
  ) => ParticipantEffect<void>;
  /** Check logical seed support from the plans before provisioning a target. */
  readonly validateSeedSource: (
    source: SnapshotParticipantTarget,
    target: SnapshotParticipantTarget,
  ) => Effect.Effect<void, SqlRecoveryUnavailableError | SqlSeedSourceError>;
  /** Logical seed with the required target database already running. */
  readonly seed: (
    target: SnapshotParticipantTarget & { readonly sourceRoot: AbsolutePath },
  ) => ParticipantEffect<void>;
}
