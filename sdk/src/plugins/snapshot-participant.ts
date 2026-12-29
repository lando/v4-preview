import type { Effect } from "effect";
import type { SqlRecoveryUnavailableError } from "../errors/index.ts";
import type { AppPlanBase, ServiceName, SnapshotHandle, SnapshotInfo } from "../schema/index.ts";
import type {
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeCwd,
  RuntimeProvider,
  RuntimeProviderRegistry,
  ServiceReadiness,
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

/** Database-specific checkpoint work under the caller's app and physical-store locks. */
export interface SnapshotParticipant {
  readonly stores: (plan: AppPlanBase) => Effect.Effect<readonly SnapshotParticipantStore[]>;
  /** Prepare before suspension; the returned capture requires stopped holders and SQLite command locks. */
  readonly prepareCapture: (
    target: SnapshotParticipantTarget,
    reason: "manual" | "pre-restore",
  ) => ParticipantEffect<CommitCapture>;
  /** Serialize manual capture with Lando's SQLite commands without requiring writable mounts. */
  readonly withCaptureLocks: <A, E, R>(
    inputs: readonly SnapshotParticipantTarget[],
    body: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlRecoveryUnavailableError, R | SnapshotParticipantServices>;
  /** May inspect a running target, but never writes data. */
  readonly validate: (input: SnapshotParticipantRestore) => ParticipantEffect<void>;
  /** Hold each SQLite writer lock across both recovery capture and its replacement. */
  readonly withRestoreLocks: <A, E, R>(
    inputs: readonly SnapshotParticipantRestore[],
    body: Effect.Effect<A, E, R>,
    captureRecovery?: boolean,
  ) => Effect.Effect<A, E | SqlRecoveryUnavailableError, R | SnapshotParticipantServices>;
  /** Same-owner holders are already stopped. */
  readonly restore: (input: SnapshotParticipantRestore) => ParticipantEffect<void>;
}
