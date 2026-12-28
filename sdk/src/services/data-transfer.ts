import { Context, type Effect, type Scope, type Stream } from "effect";
import type {
  ArchiveFormatError,
  DataChecksumMismatchError,
  DataEndpointUnsupportedError,
  DataSourceOutsideRootError,
  DataTargetExistsError,
  DataTransferError,
  SnapshotNotFoundError,
  SnapshotOwnershipError,
  StateStoreError,
  VolumeNotFoundError,
} from "../errors/index.ts";
import type {
  DataEndpoint,
  DataTransferProgress,
  DataTransferResult,
  DataTransferSpec,
  PrunePolicy,
  SnapshotFilter,
  SnapshotHandle,
  SnapshotId,
  SnapshotInfo,
  SnapshotOptions,
  SnapshotRestoreOptions,
  VolumeRef,
  VolumeSnapshotArtifact,
} from "../schema/index.ts";
import type { VolumeIdentity } from "../schema/volume-identity.ts";
import type { VolumeFill } from "./provider.ts";
import type { VolumeInitialization } from "./volume-initialization.ts";

export type DataMoverError =
  | DataTransferError
  | DataEndpointUnsupportedError
  | DataChecksumMismatchError
  | DataSourceOutsideRootError
  | DataTargetExistsError
  | SnapshotNotFoundError
  | SnapshotOwnershipError
  | VolumeNotFoundError
  | ArchiveFormatError;

/** A service endpoint that receives a prepared payload: a command's stdin, or a file in the service. */
export type ServiceTransferTarget = Extract<DataEndpoint, { readonly _tag: "serviceCmd" | "servicePath" }>;

export interface ServiceTransferInput<E = never, R = never> {
  /** Where the bytes came from. It labels events and errors; `body` is the only payload read. */
  readonly from: Extract<DataEndpoint, { readonly _tag: "hostPath" | "stream" }>;
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly to: ServiceTransferTarget;
  readonly overwrite?: boolean;
}

/** A verified payload held for one service destination until the scope that prepared it closes. */
export interface PreparedServiceTransfer {
  readonly sizeBytes: number;
  /** SHA-256 of the prepared bytes. */
  readonly digest: string;
  /** Sends the payload. It runs once; a second run, or one after the scope closes, fails. */
  readonly deliver: Effect.Effect<DataTransferResult, DataMoverError>;
}

export class DataMover extends Context.Service<
  DataMover,
  {
    readonly volumeInitialization?: (
      identity: VolumeIdentity,
    ) => Effect.Effect<VolumeInitialization, StateStoreError>;
    readonly transfer: (
      spec: DataTransferSpec,
    ) => Effect.Effect<DataTransferResult, DataMoverError, Scope.Scope>;
    /**
     * Read `body` to its end into one private, verified copy, and return the action that delivers
     * that copy to `to`. A failed body prepares nothing, and nothing reaches the service until
     * `deliver` runs, so callers can finish checks, snapshots, and claims in between.
     */
    readonly prepareServiceTransfer: <E = never, R = never>(
      input: ServiceTransferInput<E, R>,
    ) => Effect.Effect<PreparedServiceTransfer, E | DataMoverError, Scope.Scope | R>;
    /** Transfer while reporting progress events only (started, then completed); no bytes flow through this stream. Use `read` for source bytes. */
    readonly transferWithProgress: (
      spec: DataTransferSpec,
    ) => Stream.Stream<DataTransferProgress, DataMoverError, Scope.Scope>;
    /**
     * Yield source endpoint bytes for a caller-owned sink.
     * Success means the source reached EOF and its producer exited cleanly;
     * it does not certify sink receipt.
     */
    readonly read: (from: DataEndpoint) => Stream.Stream<Uint8Array, DataMoverError, Scope.Scope>;
    /** `onCommit` observes the durable handle even if the caller is interrupted before return. */
    readonly snapshot: (
      store: VolumeRef,
      opts?: SnapshotOptions,
      onCommit?: (handle: SnapshotHandle) => void,
    ) => Effect.Effect<SnapshotHandle, DataMoverError, Scope.Scope>;
    /**
     * `onCommit` observes that the volume holds the snapshot's data, even if the caller fails or is
     * interrupted before return. A failure after `beforeCommit` without it proves nothing either way.
     */
    readonly restore: <E = never, R = never>(
      handle: SnapshotHandle,
      target: VolumeRef,
      opts?: SnapshotRestoreOptions & {
        readonly beforeCommit?: Effect.Effect<void, E, R>;
        readonly onCommit?: () => void;
      },
    ) => Effect.Effect<void, DataMoverError | E, Scope.Scope | R>;
    /**
     * Replace the contents of an existing volume with what a version migration writes into a staging
     * directory inside it, as one publication: the volume keeps its identity, and its contents stay
     * unless `fill` succeeds and `beforeCommit` passes. Refuses a volume other than
     * `expectedGeneration`. `onCommitting` runs right before the contents start to change, so any
     * failure without it leaves them as they were. `onCommit` observes that the volume holds the new
     * data, even if the caller fails or is interrupted before return. A failure after `onCommitting`
     * without it proves nothing either way; the next activation finishes or discards the replacement.
     */
    readonly upgradeVolume: <E, R, CommitE = never, CommitR = never>(
      target: VolumeRef,
      fill: VolumeFill<E, R>,
      opts: {
        readonly expectedGeneration: string;
        readonly beforeCommit?: Effect.Effect<void, CommitE, CommitR>;
        readonly onCommitting?: Effect.Effect<void>;
        readonly onCommit?: () => void;
      },
    ) => Effect.Effect<void, DataMoverError | E | CommitE, Scope.Scope | R | CommitR>;
    readonly listSnapshots: (
      filter: SnapshotFilter,
    ) => Effect.Effect<ReadonlyArray<SnapshotInfo>, DataMoverError>;
    /**
     * Resolve ids and labels only within the supplied scope. An exact id wins; otherwise the
     * newest snapshot carrying the label is returned.
     */
    readonly resolveSnapshot: (
      reference: string,
      scope: SnapshotFilter,
    ) => Effect.Effect<SnapshotInfo, DataMoverError>;
    readonly removeSnapshot: (handle: SnapshotHandle) => Effect.Effect<void, DataMoverError>;
    readonly findOrphanedSnapshots: Effect.Effect<ReadonlyArray<VolumeSnapshotArtifact>, DataMoverError>;
    readonly removeOrphanedSnapshot: (
      artifact: VolumeSnapshotArtifact,
    ) => Effect.Effect<void, DataMoverError>;
    readonly pruneSnapshots: (
      policy: PrunePolicy,
    ) => Effect.Effect<ReadonlyArray<SnapshotId>, DataMoverError>;
  }
>()("@lando/core/DataMover") {}

export type DataMoverShape = DataMover["Service"];
export { SnapshotGcReport } from "../schema/data-transfer.ts";
