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

export const checkpointTransitions = defineTransitions<"absent" | "present" | "changed">()({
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
      state: (current) =>
        current === null ? "absent" : sameCheckpoint(current, record) ? "present" : "changed",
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
  owner: AppIdentity | string,
) {
  const key = typeof owner === "string" ? owner : owner.ownerKey;
  yield* requireOwnerKey(key);
  if (typeof owner !== "string" && key !== appIdentityKey("owner", owner.appRoot))
    return yield* Effect.fail(
      stateFailure("checkpoint-owner", "Checkpoint owner key disagrees with its root."),
    );
  return yield* containedCatalogPath(persistence.paths.checkpointsDir, [key]);
});

const openCheckpoint = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  owner: AppIdentity | string,
  id: string,
  kind: "manifest" | "retirement",
) {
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
      (record.id === id &&
        (typeof owner === "string"
          ? record.owner.ownerKey === owner
          : record.owner.ownerKey === owner.ownerKey && record.owner.appRoot === owner.appRoot))
        ? Effect.succeed(record)
        : Effect.fail(stateFailure("checkpoint-read", "Checkpoint content disagrees with its address.")),
    ),
  );
  return { bucket, read };
});

/** Discovery has only the directory key. The manifest schema binds it to the recorded root. */
export const readCheckpointAt = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  ownerKey: string,
  filename: string,
) {
  const retiring = filename.endsWith(".removing.json");
  const id = filename.slice(0, retiring ? -".removing.json".length : -".json".length);
  return yield* (yield* openCheckpoint(persistence, ownerKey, id, retiring ? "retirement" : "manifest")).read;
});

export const checkpointEntry = (
  persistence: SnapshotPersistence,
  { owner, id }: { readonly owner: AppIdentity; readonly id: string },
  kind: "manifest" | "retirement" = "manifest",
) => openCheckpoint(persistence, owner, id, kind);

/** Ordinary callers seed this owner-local cache with manifests held by interrupted GC.
 * Only confirmed GC itself checks the remaining on-disk manifests alone. */
export const liveCheckpointRefs = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  info: SnapshotInfo,
  cache?: Map<string, AppCheckpointInfo | null>,
) {
  const live: string[] = [];
  for (const id of new Set(info.checkpointRefs ?? [])) {
    let entry = cache?.get(id);
    if (entry === undefined) {
      entry = yield* (yield* checkpointEntry(persistence, { owner: info.owner, id })).read;
      cache?.set(id, entry);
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
