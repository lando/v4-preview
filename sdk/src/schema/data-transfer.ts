import { Schema } from "effect";

import { AppIdentity } from "./app-plan.ts";
import { EngineIdentity } from "./engine-identity.ts";
import { StorageScope } from "./mounts.ts";
import { AbsolutePath, AppId, CommandSpec, PortablePath, ServiceName } from "./primitives.ts";
import { VolumeIdentity } from "./volume-identity.ts";

/**
 * Archive container format for `hostArchive` endpoints and `copy`-mode volume
 * snapshots.
 */
export const ArchiveFormat = Schema.Literals(["tar", "tar.gz", "tar.zst"]);
export type ArchiveFormat = typeof ArchiveFormat.Type;

/**
 * A byte-movement endpoint. Every `DataMover` operation is a transfer between
 * two of these, or a snapshot/restore over a `volume`.
 */
export const DataEndpoint = Schema.Union([
  Schema.TaggedStruct("hostPath", {
    path: AbsolutePath,
    trusted: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("hostArchive", { path: AbsolutePath, format: ArchiveFormat }),
  Schema.TaggedStruct("stream", {}),
  Schema.TaggedStruct("volume", {
    app: AppId.annotate({
      description: "Recorded data app id from planDataId(plan), retained across app renames.",
    }),
    store: Schema.String,
  }),
  Schema.TaggedStruct("servicePath", {
    app: AppId.annotate({ description: "Runtime app id of the service where file access occurs." }),
    service: ServiceName,
    path: PortablePath,
  }),
  Schema.TaggedStruct("serviceCmd", {
    app: AppId.annotate({ description: "Runtime app id of the service where the command executes." }),
    service: ServiceName,
    command: CommandSpec,
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    secrets: Schema.optionalKey(
      Schema.Struct({
        substring: Schema.Array(Schema.String).annotate({
          description: "Password material matched as substring (SecretRef raw, unproven literals).",
        }),
        wholeToken: Schema.Array(Schema.String).annotate({
          description: "Password material matched whole-token (authored plan literals).",
        }),
      }),
    ).annotate({
      description:
        "Tiered credential secrets for command failure-tail redaction. Never every environment value.",
    }),
  }),
  Schema.TaggedStruct("artifact", { ref: Schema.String }),
]);
export type DataEndpoint = typeof DataEndpoint.Type;

/**
 * Opaque, content+timestamp-derived snapshot identifier.
 */
export const SnapshotId = Schema.String;
export type SnapshotId = typeof SnapshotId.Type;

/**
 * Plain string label map for persisted sidecars and filter criteria.
 */
export const LabelMap = Schema.Record(Schema.String, Schema.String);
export type LabelMap = typeof LabelMap.Type;

/**
 * Reference to a named volume (a `DataStorePlan`) owned by an app.
 */
export const VolumeRef = Schema.Struct({
  app: AppId.annotate({
    description:
      "Recorded data app id from planDataId(plan); also retained as snapshot store.app and image dev.lando.app.",
  }),
  store: Schema.String,
  scope: Schema.optionalKey(StorageScope),
});
export type VolumeRef = typeof VolumeRef.Type;

/** Stable provider locator for one native volume, available before creation. */
const volumeLocatorFields = {
  coordinationKey: Schema.NonEmptyString.annotate({
    description: "Opaque configured-endpoint and native-volume key, stable across recreation.",
  }),
  nativeName: Schema.NonEmptyString.annotate({ description: "Provider-native volume name." }),
};
export const VolumeLocator = Schema.Union([
  Schema.Struct({
    ...volumeLocatorFields,
    labels: Schema.optionalKey(LabelMap).annotate({ description: "Native labels observed on the volume." }),
    presence: Schema.optionalKey(Schema.Literal("present")).annotate({
      description: "Explicit native presence; omission means presence was not established.",
    }),
    identity: Schema.optionalKey(VolumeIdentity).annotate({
      description: "Observed generation and owner when the volume currently exists with provenance.",
    }),
  }),
  Schema.Struct({
    ...volumeLocatorFields,
    presence: Schema.Literal("absent").annotate({
      description: "A successful native inspection proved the volume does not exist.",
    }),
    identity: Schema.optionalKey(Schema.Never),
  }),
]);
export type VolumeLocator = typeof VolumeLocator.Type;

/**
 * Provider-observed metadata for a named volume.
 */
export const VolumeInfo = Schema.Struct({
  ref: VolumeRef,
  identity: Schema.optionalKey(VolumeIdentity).annotate({
    description: "Owner-bound physical identity; absent facts must not authorize physical recovery.",
  }),
  instanceId: Schema.optionalKey(Schema.String).annotate({
    description: "Provider-observed identity for this physical volume creation.",
  }),
  provenance: Schema.optionalKey(Schema.Literals(["known", "legacy"])).annotate({
    description: "Whether the provider can prove this volume creation's identity.",
  }),
  createdAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  sizeBytes: Schema.optionalKey(Schema.Number),
  labels: Schema.optionalKey(LabelMap),
});
export type VolumeInfo = typeof VolumeInfo.Type;

/**
 * Match criteria for listing volumes.
 */
export const VolumeFilter = Schema.Struct({
  app: Schema.optionalKey(AppId).annotate({
    description: "Match the recorded data app id, retained across app renames.",
  }),
  store: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(StorageScope),
  labels: Schema.optionalKey(LabelMap),
});
export type VolumeFilter = typeof VolumeFilter.Type;

/**
 * Opaque handle to a provider-native volume snapshot.
 */
export const VolumeSnapshotRef = Schema.Struct({
  provider: Schema.String,
  engine: Schema.optionalKey(EngineIdentity).annotate({
    description: "Recording engine of a managed native snapshot. Older references may be unbound.",
  }),
  id: Schema.String,
  digest: Schema.String.annotate({
    description: "SHA-256 digest or provider-observed immutable artifact identity.",
  }),
  sizeBytes: Schema.Number.annotate({ description: "Provider-observed immutable artifact size." }),
  format: Schema.Literals(["tar", "native"]).annotate({
    description: "Immutable artifact format used by the provider snapshot.",
  }),
});
export type VolumeSnapshotRef = typeof VolumeSnapshotRef.Type;

export const VolumeSnapshotInspection = Schema.Struct({
  engine: EngineIdentity.annotate({ description: "Engine observed throughout snapshot inspection." }),
  status: Schema.Literals(["present", "absent"]).annotate({
    description: "Verified state of the exact reference. Inconclusive inspection fails.",
  }),
});
export type VolumeSnapshotInspection = typeof VolumeSnapshotInspection.Type;

/** Provider-observed snapshot image, independent of the host snapshot index. */
export const VolumeSnapshotArtifact = Schema.Struct({
  ref: VolumeSnapshotRef.annotate({ description: "Immutable provider snapshot reference." }),
  createdAt: Schema.DateTimeUtcFromString.annotate({ description: "Provider image creation time." }),
  labels: LabelMap.annotate({
    description:
      "Labels carried by the snapshot image; dev.lando.app records the data app id, not the current runtime app id.",
  }),
});
export type VolumeSnapshotArtifact = typeof VolumeSnapshotArtifact.Type;

export const SnapshotGcOrphan = Schema.Struct({
  id: Schema.String.annotate({ description: "Provider snapshot identifier." }),
  provider: Schema.String.annotate({ description: "Provider that holds the snapshot image." }),
  sizeBytes: Schema.Number.annotate({ description: "Provider image size in bytes." }),
  createdAt: Schema.DateTimeUtcFromString.annotate({ description: "Provider image creation time." }),
  app: Schema.optionalKey(Schema.String).annotate({ description: "Recorded data app label when present." }),
});
export const SnapshotGcProviderReport = Schema.Struct({
  provider: Schema.String.annotate({ description: "Provider inspected for orphaned images." }),
  status: Schema.Literals(["checked", "unavailable", "failed"]).annotate({
    description:
      "checked: inspected; unavailable: not running or not reachable without starting it; failed: inspection or removal errored.",
  }),
  error: Schema.optionalKey(Schema.String).annotate({
    description: "Why the provider was unavailable or failed, when known.",
  }),
  orphans: Schema.Array(SnapshotGcOrphan).annotate({
    description: "Unindexed snapshot images eligible for removal.",
  }),
});
export const SnapshotGcReport = Schema.Struct({
  providers: Schema.Array(SnapshotGcProviderReport).annotate({
    description: "Inspection result for each native-snapshot provider.",
  }),
  totalCount: Schema.Number.annotate({ description: "Number of eligible orphaned snapshot images." }),
  totalBytes: Schema.Number.annotate({ description: "Total provider image size of eligible orphans." }),
  removedCount: Schema.Number.annotate({ description: "Number of orphan removal operations completed." }),
  prune: Schema.Boolean.annotate({ description: "Whether removal was requested." }),
});
export type SnapshotGcReport = typeof SnapshotGcReport.Type;

/**
 * Request to snapshot a volume natively.
 */
export const VolumeSnapshotSpec = Schema.Struct({
  volume: VolumeRef,
  snapshotId: Schema.optionalKey(SnapshotId),
  label: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(LabelMap),
});
export type VolumeSnapshotSpec = typeof VolumeSnapshotSpec.Type;

/**
 * Request to restore a native snapshot into a target volume.
 */
export const VolumeRestoreSpec = Schema.Struct({
  snapshot: VolumeSnapshotRef,
  target: VolumeRef,
  expectedTargetGeneration: VolumeIdentity.fields.generation,
  overwrite: Schema.optionalKey(Schema.Boolean),
});
export type VolumeRestoreSpec = typeof VolumeRestoreSpec.Type;

/**
 * Request to copy a host source into a path inside a service.
 */
export const ServiceCopyInSpec = Schema.Struct({
  sourcePath: AbsolutePath,
  targetPath: PortablePath,
  format: Schema.optionalKey(ArchiveFormat),
  overwrite: Schema.optionalKey(Schema.Boolean),
});
export type ServiceCopyInSpec = typeof ServiceCopyInSpec.Type;

/**
 * Request to stream a path out of a service.
 */
export const ServiceCopyOutSpec = Schema.Struct({
  sourcePath: PortablePath,
  format: Schema.optionalKey(ArchiveFormat),
});
export type ServiceCopyOutSpec = typeof ServiceCopyOutSpec.Type;

/**
 * A single byte-movement request between two endpoints.
 */
export const DataTransferSpec = Schema.Struct({
  from: DataEndpoint,
  to: DataEndpoint,
  overwrite: Schema.optionalKey(Schema.Boolean),
  expectedDigest: Schema.optionalKey(Schema.String),
});
export type DataTransferSpec = typeof DataTransferSpec.Type;

/**
 * Outcome of a completed transfer.
 */
export const DataTransferResult = Schema.Struct({
  accelerated: Schema.Boolean,
  sizeBytes: Schema.optionalKey(Schema.Number),
  digest: Schema.optionalKey(Schema.String),
});
export type DataTransferResult = typeof DataTransferResult.Type;

/**
 * Streaming progress for a transfer in flight.
 */
export const DataTransferProgress = Schema.Struct({
  phase: Schema.Literals(["started", "completed"]),
  transferredBytes: Schema.Number,
  totalBytes: Schema.optionalKey(Schema.Number),
  digest: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type DataTransferProgress = typeof DataTransferProgress.Type;

const SnapshotDataVersion = Schema.Struct({
  label: Schema.String.annotate({ description: "Database product name." }),
  series: Schema.String.annotate({ description: "On-disk database version series at capture." }),
  source: Schema.Literals(["record", "running-image", "applied-plan"]).annotate({
    description: "Evidence used to determine the on-disk series.",
  }),
});

export const SnapshotMetadata = Schema.Union([
  Schema.Struct({
    capture: Schema.optionalKey(Schema.Never),
    service: ServiceName.annotate({ description: "Database service captured by the snapshot." }),
    volumeInstanceId: Schema.String.annotate({
      description: "Physical source volume creation identity.",
    }),
    family: Schema.String.annotate({ description: "Observed database family." }),
    version: Schema.optionalKey(Schema.String).annotate({ description: "Observed database version." }),
    dataVersion: Schema.optionalKey(SnapshotDataVersion).annotate({
      description: "Database series evidence, separate from an observed server version.",
    }),
    imageIdentity: Schema.String.annotate({ description: "Observed immutable runtime image identity." }),
    path: Schema.optionalKey(Schema.Never),
    recoveryReason: Schema.Literals(["manual", "reset", "restore", "import", "seed", "upgrade"]).annotate({
      description: "Reason this durable recovery point was created.",
    }),
  }),
  Schema.Struct({
    capture: Schema.optionalKey(Schema.Never),
    service: ServiceName.annotate({ description: "Database service captured by the snapshot." }),
    family: Schema.Literal("sqlite").annotate({ description: "Database file format." }),
    path: Schema.String.annotate({ description: "Canonical relative SQLite database path." }),
    version: Schema.String.annotate({ description: "SQLite version recorded as provenance." }),
    recoveryReason: Schema.Literals(["manual", "reset", "restore", "import"]).annotate({
      description: "Reason the SQLite snapshot was created.",
    }),
    volumeInstanceId: Schema.optionalKey(Schema.Never),
    imageIdentity: Schema.optionalKey(Schema.Never),
    dataVersion: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    capture: Schema.Literal("offline-volume").annotate({
      description: "Snapshot was captured directly from a stopped volume without a database container.",
    }),
    service: ServiceName.annotate({ description: "Database service captured by the snapshot." }),
    volumeInstanceId: Schema.String.annotate({
      description: "Physical source volume creation identity.",
    }),
    family: Schema.String.annotate({ description: "Observed database family." }),
    dataVersion: Schema.optionalKey(SnapshotDataVersion).annotate({
      description: "Database series evidence, separate from an observed server version.",
    }),
    recoveryReason: Schema.Literals(["restore", "upgrade"]).annotate({
      description: "Reason this offline recovery point was created.",
    }),
    version: Schema.optionalKey(Schema.Never),
    imageIdentity: Schema.optionalKey(Schema.Never),
    path: Schema.optionalKey(Schema.Never),
  }),
]);
export type SnapshotMetadata = typeof SnapshotMetadata.Type;

/**
 * Options for taking a volume snapshot.
 */
export const SnapshotOptions = Schema.Struct({
  format: Schema.optionalKey(ArchiveFormat),
  volumeSnapshot: Schema.optionalKey(Schema.Literals(["copy", "native"])),
  label: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(LabelMap),
  repoGroupKey: Schema.optionalKey(Schema.String).annotate({
    description: "Repository grouping hint for snapshot listings; never ownership proof.",
  }),
  metadata: Schema.optionalKey(SnapshotMetadata).annotate({
    description: "Database compatibility and recovery metadata supplied by the caller.",
  }),
});
export type SnapshotOptions = typeof SnapshotOptions.Type;

/**
 * Options for restoring a volume snapshot.
 */
export const SnapshotRestoreOptions = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(["restore", "seed"])).annotate({
    description:
      "restore (default) requires the snapshot's original physical volume instance; seed requires a freshly created volume of the snapshot's own app, owner, and store with an in-progress initialization claim.",
  }),
});
export type SnapshotRestoreOptions = typeof SnapshotRestoreOptions.Type;

/**
 * Handle returned by `snapshot`, enough to locate the snapshot sidecar.
 */
export const SnapshotHandle = Schema.Struct({
  ownerKey: Schema.String.annotate({ description: "Owner catalog containing this snapshot." }),
  id: SnapshotId,
  store: VolumeRef,
});
export type SnapshotHandle = typeof SnapshotHandle.Type;

/**
 * StateStore version of the DataMover snapshot sidecar. Version 7 adds private native
 * removal evidence. Earlier versions added checkpoint references (6), the recording
 * engine (5), offline-volume metadata (4), data-series evidence (3) and SQLite
 * metadata (2). All decode unchanged.
 */
export const SNAPSHOT_INFO_VERSION = 7;

/**
 * Persisted snapshot sidecar record.
 */
export const SnapshotInfo = Schema.Struct({
  owner: AppIdentity.annotate({ description: "Canonical snapshot owner and optional repository group." }),
  id: SnapshotId,
  store: VolumeRef,
  digest: Schema.String,
  sizeBytes: Schema.Number,
  createdAt: Schema.DateTimeUtcFromString,
  format: Schema.optionalKey(ArchiveFormat),
  label: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(LabelMap),
  native: Schema.optionalKey(VolumeSnapshotRef),
  checkpointRefs: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "App checkpoint IDs protecting this snapshot independently of retention limits.",
  }),
  metadata: Schema.optionalKey(SnapshotMetadata).annotate({
    description: "Database compatibility and recovery metadata recorded at creation.",
  }),
  sourceVolumeGeneration: Schema.optionalKey(Schema.String).annotate({
    description:
      "Physical volume generation observed at capture, independent of database metadata; a physical restore requires it.",
  }),
});
export type SnapshotInfo = typeof SnapshotInfo.Type;

export const snapshotHandle = (info: SnapshotInfo): SnapshotHandle => ({
  ownerKey: info.owner.ownerKey,
  id: info.id,
  store: info.store,
});

/**
 * Match criteria for listing snapshots.
 */
export const SnapshotFilter = Schema.Struct({
  id: Schema.optionalKey(SnapshotId),
  app: Schema.optionalKey(AppId).annotate({
    description:
      "Recorded data app id. Resolve a current applied runtime app id to its data id before filtering; canonical-owner path selection remains separate.",
  }),
  store: Schema.optionalKey(Schema.String),
  ownerKey: Schema.optionalKey(Schema.String).annotate({ description: "Match the snapshot owner's key." }),
  repoGroupKey: Schema.optionalKey(Schema.String).annotate({
    description: "Match the snapshot owner's repository group.",
  }),
  service: Schema.optionalKey(ServiceName).annotate({
    description: "Database service captured by the snapshot.",
  }),
  scope: Schema.optionalKey(StorageScope),
  label: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(LabelMap),
  createdAfter: Schema.optionalKey(Schema.DateTimeUtcFromString),
  createdBefore: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type SnapshotFilter = typeof SnapshotFilter.Type;

/**
 * Retention policy for pruning snapshots.
 */
export const PrunePolicy = Schema.Struct({
  filter: Schema.optionalKey(SnapshotFilter),
  keepLatest: Schema.optionalKey(Schema.Number),
  recovery: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Prune automatic recovery snapshots instead of manual or unclassified snapshots. Defaults to false.",
  }),
  includeUpgrade: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Include upgrade restore points in explicit recovery pruning. Defaults to false.",
  }),
  retainSnapshotIds: Schema.optionalKey(Schema.Array(SnapshotId)).annotate({
    description:
      "Keep these snapshots first within the selected bucket's keepLatest budget, regardless of timestamp.",
  }),
});
export type PrunePolicy = typeof PrunePolicy.Type;

/**
 * Previews and deletions select the same bucket. Upgrade points are protected from
 * automatic retention, and eligible only for explicit recovery pruning.
 */
export const snapshotInPruneBucket = (
  snapshot: Pick<SnapshotInfo, "metadata" | "checkpointRefs">,
  recovery: boolean,
  includeUpgrade = false,
): boolean => {
  if (snapshot.checkpointRefs?.length) return false;
  const reason = snapshot.metadata?.recoveryReason;
  if (reason === "upgrade") return recovery && includeUpgrade;
  const manual = reason === undefined || reason === "manual";
  return recovery ? !manual : manual;
};
