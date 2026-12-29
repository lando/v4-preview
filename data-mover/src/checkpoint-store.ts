import { mapFailures } from "@lando/sdk/command-result";
import { AppCheckpointConflictError, StateStoreError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppCheckpointInfo,
  type AppIdentity,
  type SnapshotHandle,
  type SnapshotInfo,
  appIdentityKey,
  snapshotHandle,
} from "@lando/sdk/schema";
import type { StateBucket } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import type { SnapshotPersistence } from "./snapshot-catalog.ts";
import { containedCatalogPath, requireOwnerKey, stateFailure } from "./snapshot-paths.ts";

export const CHECKPOINT_VERSION = 2;
const isCheckpointId = Schema.is(AppCheckpointInfo.fields.id);

export const checkpointTransitions = defineTransitions<"absent" | "present">()({
  publish: { from: ["absent"], to: "present", settledIn: ["present"] },
  remove: { from: ["present"], to: "absent", settledIn: ["absent"] },
  remember: { from: ["absent"], to: "present", settledIn: ["present"] },
  complete: { from: ["present"], to: "absent", settledIn: ["absent"] },
});

export const advanceCheckpointEntry = (
  bucket: StateBucket<AppCheckpointInfo>,
  operation: keyof typeof checkpointTransitions.edges,
  record: AppCheckpointInfo,
) =>
  bucket
    .transition({
      transitions: checkpointTransitions,
      operation,
      state: (current) => (current === null ? "absent" : "present"),
      next: (to) => (to === "present" ? record : null),
      illegal: (cause) => stateFailure("checkpoint-transition", cause),
    })
    .pipe(mapFailures((cause) => stateFailure("checkpoint-write", cause)));

export const sameSnapshotHandle = (left: SnapshotHandle, right: SnapshotHandle): boolean =>
  left.ownerKey === right.ownerKey &&
  left.id === right.id &&
  left.store.app === right.store.app &&
  left.store.store === right.store.store &&
  left.store.scope === right.store.scope;

export const sameCheckpoint = (left: AppCheckpointInfo, right: AppCheckpointInfo): boolean =>
  JSON.stringify(Schema.encodeSync(AppCheckpointInfo)(left)) ===
  JSON.stringify(Schema.encodeSync(AppCheckpointInfo)(right));

export const changedCheckpoint = (checkpoint: AppCheckpointInfo) =>
  new AppCheckpointConflictError({
    checkpointId: checkpoint.id,
    message: `Checkpoint ${checkpoint.id} disagrees with its owner, members, or confirmed manifest.`,
    reason: "manifest-mismatch",
    remediation: "List the app's checkpoints again before retrying.",
  });

export const checkpointOwnerDirectory = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  owner: AppIdentity,
) {
  yield* requireOwnerKey(owner.ownerKey);
  if (owner.ownerKey !== appIdentityKey("owner", owner.appRoot))
    return yield* Effect.fail(
      stateFailure("checkpoint-owner", "Checkpoint owner key disagrees with its root."),
    );
  return yield* containedCatalogPath(persistence.paths.checkpointsDir, [owner.ownerKey]);
});

export const checkpointEntry = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  address: { readonly owner: AppIdentity; readonly id: string },
  kind: "manifest" | "retirement" = "manifest",
) {
  const { owner, id } = address;
  if (!isCheckpointId(id))
    return yield* Effect.fail(stateFailure("checkpoint-id", "Expected a checkpoint UUID."));
  const directory = yield* checkpointOwnerDirectory(persistence, owner);
  const key = `${id}${kind === "retirement" ? ".removing" : ""}.json`;
  const bucket = yield* persistence.stateStore
    .open({
      root: { path: AbsolutePath.make(directory) },
      key,
      schema: AppCheckpointInfo,
      version: CHECKPOINT_VERSION,
      codec: "json",
      onCorrupt: "fail",
      onVersionMismatch: (raw, version) => {
        if (version === 1) return Schema.decodeUnknownSync(AppCheckpointInfo)(raw);
        throw new StateStoreError({
          reason: "version",
          operation: "read-checkpoint",
          storedVersion: version,
          supportedVersion: CHECKPOINT_VERSION,
          remediation: `Checkpoint envelope version ${version} could not be migrated to ${CHECKPOINT_VERSION}.`,
        });
      },
    })
    .pipe(mapFailures((cause) => stateFailure("checkpoint-open", cause)));
  const read = bucket.get.pipe(
    mapFailures((cause) => stateFailure("checkpoint-read", cause)),
    Effect.flatMap((record) =>
      record === null ||
      (record.id === id && record.owner.ownerKey === owner.ownerKey && record.owner.appRoot === owner.appRoot)
        ? Effect.succeed(record)
        : Effect.fail(stateFailure("checkpoint-read", "Checkpoint content disagrees with its address.")),
    ),
  );
  return { bucket, read };
});

/** A staged pin becomes live only when the exact manifest appears. While deciding whether
 * to remove a snapshot, all callers hold its lock; publication holds it until commit. */
export const liveCheckpointRefs = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  info: SnapshotInfo,
  cache?: Map<string, AppCheckpointInfo | null>,
) {
  const live: string[] = [];
  for (const id of new Set(info.checkpointRefs ?? [])) {
    const key = `${info.owner.ownerKey}:${id}`;
    let entry = cache?.get(key);
    if (entry === undefined) {
      entry = yield* (yield* checkpointEntry(persistence, { owner: info.owner, id })).read;
      cache?.set(key, entry);
    }
    if (entry === null) continue;
    if (!entry.members.some(({ handle }) => sameSnapshotHandle(handle, snapshotHandle(info))))
      return yield* Effect.fail(
        stateFailure("checkpoint-read", "Snapshot pin disagrees with the committed manifest."),
      );
    live.push(id);
  }
  return live;
});
