import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { LandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { errnoCode } from "@lando/sdk/errors";
import { AbsolutePath, type AppCheckpointInfo, appIdentityKey } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { readCheckpointAt, sameCheckpoint } from "./checkpoint-store.ts";
import { type PendingRecovery, RECOVERY_JOURNAL, recoveryJournal } from "./recovery-journal.ts";
import { hasSnapshotLeftovers } from "./snapshot-captures.ts";
import {
  type SnapshotPersistence,
  type SnapshotSidecar,
  readSnapshotAt,
  readSnapshotDirectory,
} from "./snapshot-catalog.ts";
import {
  containedCatalogPath,
  ownerDirectoryPattern,
  requireOwnerKey,
  snapshotArchivePath,
  stateFailure,
} from "./snapshot-paths.ts";

const inspect = (path: string) =>
  Effect.tryPromise({
    try: () => lstat(path),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      errnoCode(cause) === "ENOENT" ? Effect.succeed(undefined) : Effect.fail(stateFailure("inspect", cause)),
    ),
  );

export const archiveEvidence = Effect.fnUntraced(function* (path: string) {
  const archive = yield* inspect(path);
  if (archive === undefined) return "absent";
  if (!archive.isFile()) return yield* Effect.fail(stateFailure("snapshot-archive", path));
  return `${archive.dev}:${archive.ino}:${archive.size}:${archive.mtimeMs}:${archive.ctimeMs}`;
});

// Containment alone permits links to other owners or stores inside the same catalog.
const directory = Effect.fnUntraced(function* (path: string) {
  const stat = yield* inspect(path);
  if (stat === undefined) return [];
  if (!stat.isDirectory()) return yield* Effect.fail(stateFailure("validate-directory", path));
  return (yield* readSnapshotDirectory(path)).sort((a, b) => a.name.localeCompare(b.name));
});

const ownerKeys = Effect.fnUntraced(function* (paths: LandoPaths) {
  const keys = new Set<string>();
  for (const path of [paths.snapshotsDir, paths.checkpointsDir]) {
    for (const entry of yield* directory(path))
      if (ownerDirectoryPattern.test(entry.name)) keys.add(entry.name);
  }
  return [...keys].sort();
});

/** Re-read a single owner for the post-confirmation and post-lock checks. Never walk arbitrary trees. */
export const readRecoveryOwner = Effect.fnUntraced(function* (access: SnapshotPersistence, ownerKey: string) {
  yield* requireOwnerKey(ownerKey);
  const { paths } = access;
  for (const path of [paths.snapshotsDir, paths.checkpointsDir]) {
    const stat = yield* inspect(path);
    if (stat !== undefined && !stat.isDirectory())
      return yield* Effect.fail(stateFailure("validate-directory", path));
  }
  const manifests: AppCheckpointInfo[] = [];
  const ordinaryRetirements: AppCheckpointInfo[] = [];
  let pending: PendingRecovery | null = null;
  const snapshots: SnapshotSidecar[] = [];
  const archives = new Map<string, string>();
  const checkpoints = join(paths.checkpointsDir, ownerKey);
  for (const file of yield* directory(checkpoints)) {
    if (!file.name.endsWith(".json")) continue;
    if (!file.isFile()) return yield* Effect.fail(stateFailure("checkpoint-read", file.name));
    if (file.name === RECOVERY_JOURNAL) {
      pending = (yield* recoveryJournal(access, ownerKey)).pending;
      continue;
    }
    const record = yield* readCheckpointAt(access, ownerKey, file.name);
    if (record !== null)
      (file.name.endsWith(".removing.json") ? ordinaryRetirements : manifests).push(record);
  }
  const retiringById = new Map<string, AppCheckpointInfo>();
  for (const retiring of [...ordinaryRetirements, ...(pending?.checkpoints ?? [])]) {
    const prior = retiringById.get(retiring.id) ?? manifests.find(({ id }) => id === retiring.id);
    if (prior !== undefined && !sameCheckpoint(prior, retiring))
      return yield* Effect.fail(stateFailure("checkpoint-retirement", retiring.id));
    retiringById.set(retiring.id, retiring);
  }
  const retirements = [...retiringById.values()];
  const owner = paths.ownerSnapshotsDir(ownerKey);
  for (const store of yield* directory(owner)) {
    if (store.isSymbolicLink()) return yield* Effect.fail(stateFailure("snapshot-store", store.name));
    if (!store.isDirectory()) continue;
    for (const file of yield* directory(join(owner, store.name))) {
      if (!file.name.endsWith(".json")) continue;
      if (!file.isFile()) return yield* Effect.fail(stateFailure("read-sidecar", file.name));
      const id = file.name.slice(0, -".json".length);
      const info = yield* readSnapshotAt(access, { ownerKey, id, store: { store: store.name } });
      if (info === undefined) continue;
      snapshots.push(info);
      if (info.native !== undefined) continue;
      const path = yield* snapshotArchivePath(paths, info);
      archives.set(path, yield* archiveEvidence(path));
    }
  }
  const records = [...manifests, ...retirements, ...snapshots];
  const root = pending?.root ?? records[0]?.owner.appRoot;
  if (root === undefined) return undefined;
  if (records.some((record) => record.owner.appRoot !== root))
    return yield* Effect.fail(stateFailure("recovery-owner", ownerKey));
  const dataRoot = AbsolutePath.make(yield* containedCatalogPath(paths.roots.userDataRoot, []));
  if (records.some(({ owner }) => owner.dataRoot !== undefined && owner.dataRoot !== dataRoot))
    return yield* Effect.fail(stateFailure("recovery-data-root", ownerKey));
  const key = JSON.stringify([
    "recovery",
    dataRoot,
    manifests,
    ordinaryRetirements,
    pending,
    snapshots,
    [...archives],
  ]);
  const approval = `v1:${sha256Hex(key).slice(0, 32)}`;
  return {
    root,
    dataRoot,
    apps: new Set([
      ...snapshots.map((info) => info.store.app),
      ...manifests.map((entry) => entry.dataName),
      ...retirements.map((entry) => entry.dataName),
      ...(pending?.snapshots.map(({ store }) => store.app) ?? []),
    ]),
    directory: snapshots.length > 0 ? owner : checkpoints,
    manifests,
    retirements,
    ordinaryRetirements,
    pending,
    snapshots,
    archives,
    approval,
  };
});

/** A broken catalog cannot authorize partial removal of that owner or hide another owner. */
export const recoveryInventory = Effect.fn("DataMover.recoveryInventory")(function* (
  access: SnapshotPersistence,
  only?: string,
) {
  const records = [];
  const unreadable = [];
  const keys =
    only === undefined
      ? yield* ownerKeys(access.paths).pipe(Effect.result)
      : Result.succeed([appIdentityKey("owner", only)]);
  if (Result.isFailure(keys)) {
    unreadable.push({ path: access.paths.roots.userDataRoot, error: keys.failure });
  } else {
    for (const key of keys.success) {
      const result = yield* readRecoveryOwner(access, key).pipe(Effect.result);
      if (Result.isFailure(result)) {
        const path = result.failure.operation?.startsWith("checkpoint")
          ? join(access.paths.checkpointsDir, key)
          : access.paths.ownerSnapshotsDir(key);
        unreadable.push({ path, error: result.failure });
      } else if (result.success !== undefined) {
        records.push(result.success);
      } else if (yield* hasSnapshotLeftovers(access, key).pipe(Effect.catch(() => Effect.succeed(true)))) {
        unreadable.push({
          path: access.paths.ownerSnapshotsDir(key),
          error: stateFailure("unattributed-archives", key),
        });
      }
    }
  }
  return { records, unreadable };
});
