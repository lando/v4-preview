import { Schema } from "effect";
import { AppIdentity, appIdentityKey } from "./app-plan.ts";
import { SnapshotHandle } from "./data-transfer.ts";
import { AppId, ServiceName } from "./primitives.ts";

// ==== Checkpoint manifest ====

const checkpointId = Schema.String.check(Schema.isUUID(), Schema.isPattern(/^[0-9a-f-]+$/u)).annotate({
  description: "Unique checkpoint identifier in lowercase UUID form.",
});

const snapshotPathSegment = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^/\\\0:]+$/u));

const checkpointMember = Schema.Struct({
  service: ServiceName.annotate({ description: "Service associated with this store." }),
  store: snapshotPathSegment.annotate({ description: "Native store name or declared SQLite store key." }),
  handle: SnapshotHandle.mapFields((fields) => ({
    ...fields,
    id: snapshotPathSegment.annotate({ description: "Identifier of the member snapshot." }),
  })).annotate({ description: "Address of the existing DataMover snapshot." }),
});

export const AppCheckpointInfo = Schema.Struct({
  id: checkpointId,
  owner: AppIdentity.annotate({
    description: "Canonical app identity owning the manifest and its snapshots.",
  }),
  dataName: AppId.annotate({ description: "Application data identity recorded at capture." }),
  createdAt: Schema.String.annotate({
    description: "UTC instant at which the checkpoint was captured.",
  }).pipe(Schema.decodeTo(Schema.DateTimeUtcFromString)),
  recoveryReason: Schema.Literals(["manual", "pre-restore"]).annotate({
    description: "Whether the user requested capture or a restore created this recovery point.",
  }),
  selection: Schema.optionalKey(
    Schema.Literals(["all-eligible", "explicit", "checkpoint", "filtered"]),
  ).annotate({
    description: "Manual selection or scope of the restore being backed up. Absent on older checkpoints.",
  }),
  archiveBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Total stored archive bytes, omitted if unknown or any member is provider-native.",
  }),
  label: Schema.optionalKey(Schema.String).annotate({ description: "User-assigned checkpoint label." }),
  note: Schema.optionalKey(Schema.String).annotate({ description: "User-supplied note about the capture." }),
  git: Schema.optionalKey(
    Schema.Struct({
      head: Schema.NonEmptyString.annotate({ description: "Checked-out commit at capture." }),
      branch: Schema.optionalKey(Schema.String).annotate({ description: "Branch, if HEAD was attached." }),
      dirty: Schema.Boolean.annotate({ description: "Whether the working tree had uncommitted changes." }),
    }),
  ).annotate({ description: "Informational Git state at capture; restoring does not change it." }),
  members: Schema.NonEmptyArray(checkpointMember).annotate({
    description: "At least one snapshot, with no more than one snapshot per store.",
  }),
})
  .check(
    Schema.makeFilter(({ owner, dataName, members, recoveryReason, selection }) => {
      if (
        selection !== undefined &&
        (recoveryReason === "manual") !== (selection === "all-eligible" || selection === "explicit")
      ) {
        return { path: ["selection"], issue: "Selection does not match the checkpoint's recovery reason." };
      }
      if (owner.ownerKey !== appIdentityKey("owner", owner.appRoot)) {
        return { path: ["owner", "ownerKey"], issue: "Checkpoint owner key does not match its root." };
      }
      const stores = new Set<string>();
      for (const [index, { store, handle }] of members.entries()) {
        if (
          handle.ownerKey !== owner.ownerKey ||
          handle.store.app !== dataName ||
          handle.store.store !== store
        ) {
          return {
            path: ["members", index, "handle"],
            issue: "Snapshot address does not match its checkpoint.",
          };
        }
        if (stores.has(store)) {
          return {
            path: ["members", index, "store"],
            issue: "A checkpoint can contain only one snapshot per store.",
          };
        }
        stores.add(store);
      }
      return undefined;
    }),
  )
  .annotate({
    identifier: "AppCheckpointInfo",
    description: "An app-owned recovery point grouping snapshots of Lando-managed stores.",
  });
export type AppCheckpointInfo = typeof AppCheckpointInfo.Type;

// ==== Operation results ====

const listedCheckpoint = AppCheckpointInfo.mapFields(
  (fields) => ({
    ...fields,
    restoreIssue: Schema.optionalKey(
      Schema.Struct({
        reason: Schema.String.annotate({ description: "Machine-readable reason for the warning." }),
        message: Schema.String.annotate({
          description: "What the applied plan reveals about a full restore.",
        }),
      }),
    ).annotate({ description: "Offline restore warning. Its absence does not prove readiness." }),
  }),
  { unsafePreserveChecks: true },
);

export const AppCheckpointListResult = Schema.Struct({
  checkpoints: Schema.Array(listedCheckpoint).annotate({
    description: "The app's checkpoints in newest-first order.",
  }),
}).annotate({
  identifier: "AppCheckpointListResult",
  description: "Checkpoint manifests available to an app.",
});
export type AppCheckpointListResult = typeof AppCheckpointListResult.Type;

export const AppCheckpointRestoreResult = Schema.Struct({
  checkpoint: AppCheckpointInfo.annotate({ description: "Checkpoint used as the source for the restore." }),
  recovery: Schema.optionalKey(AppCheckpointInfo).annotate({
    description: "Recovery checkpoint captured just before the restore, unless skipped.",
  }),
  undoCommand: Schema.optionalKey(Schema.String).annotate({
    description: "Command to restore the pre-restore checkpoint, if captured.",
  }),
  restored: Schema.Array(Schema.String).annotate({
    description: "Store names restored from the checkpoint.",
  }),
}).annotate({
  identifier: "AppCheckpointRestoreResult",
  description: "Receipt for a completed checkpoint restore.",
});
export type AppCheckpointRestoreResult = typeof AppCheckpointRestoreResult.Type;

export const AppCheckpointRemovalResult = Schema.Struct({
  removed: Schema.Array(checkpointId).annotate({ description: "Identifiers of the removed checkpoints." }),
}).annotate({
  identifier: "AppCheckpointRemovalResult",
  description: "Receipt for checkpoint removal or pruning.",
});
export type AppCheckpointRemovalResult = typeof AppCheckpointRemovalResult.Type;
