import { readdir, rmdir, unlink } from "node:fs/promises";
import type { LandoPaths } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { SnapshotNotFoundError, StateStoreError, errnoCode } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppIdentity,
  SNAPSHOT_INFO_VERSION,
  type SnapshotFilter,
  type SnapshotHandle,
  SnapshotInfo,
  appIdentityKey,
  snapshotHandle,
} from "@lando/sdk/schema";
import {
  PathsService,
  type RuntimeProviderRegistry,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { Context, DateTime, Effect, Schema } from "effect";
import { checkpointEntry, liveCheckpointRefs } from "./checkpoint-store.ts";
import { recoveryJournal } from "./recovery-journal.ts";
import { withRetentionRead } from "./snapshot-lock.ts";
import {
  type SnapshotAddress,
  containedSnapshotPath,
  ownerDirectoryPattern,
  requireOwnerKey,
  snapshotPaths,
  snapshotStoreIdentity,
  stateFailure,
} from "./snapshot-paths.ts";
import { SnapshotRetention } from "./snapshot-retention.ts";

export interface SnapshotPersistence {
  readonly paths: LandoPaths;
  readonly stateStore: StateStoreShape;
  readonly providerRegistry?: Context.Service.Shape<typeof RuntimeProviderRegistry>;
}

export const SnapshotSidecar = Schema.Struct({
  ...SnapshotInfo.fields,
  nativeRemovalProof: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
});
export type SnapshotSidecar = typeof SnapshotSidecar.Type;

// The SDK removal API accepts only a handle. Carry the verified sidecar through
// retirement so that a replacement at the same address cannot inherit approval.
export const ExpectedSnapshotSidecar = Context.Reference<SnapshotSidecar | null | undefined>(
  "@lando/data-mover/ExpectedSnapshotSidecar",
  { defaultValue: () => undefined },
);

// GC's engine-bound proof records intent. An unbound checkpoint receipt has a separate
// domain and is written only after the provider confirms deletion of this exact member.
export const checkpointReceipt = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  { nativeRemovalProof: _proof, ...info }: SnapshotSidecar,
) {
  const store = yield* snapshotStoreIdentity(persistence);
  return sha256Hex(canonicalJson(["checkpoint-deleted-v1", store, Schema.encodeSync(SnapshotInfo)(info)]));
});

export const unboundCheckpointMember = (info: SnapshotSidecar) =>
  info.native !== undefined &&
  info.native.engine === undefined &&
  info.native.provider !== "lando" &&
  (info.checkpointRefs?.length ?? 0) > 0;

// A stale pin alone is not a retirement. Abandoned captures remain eligible for pruning.
export const pendingNativeRemoval = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  info: SnapshotSidecar,
) {
  if (info.nativeRemovalProof !== undefined) return true;
  if (!unboundCheckpointMember(info)) return false;
  for (const id of info.checkpointRefs ?? []) {
    const entry = yield* checkpointEntry(persistence, { owner: info.owner, id }, "retirement");
    if ((yield* entry.read) !== null) return true;
  }
  return false;
});

export const hasCheckpointReceipt = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  info: SnapshotSidecar,
) {
  return (
    unboundCheckpointMember(info) &&
    info.nativeRemovalProof !== undefined &&
    info.nativeRemovalProof === (yield* checkpointReceipt(persistence, info))
  );
});

export const openSnapshot = Effect.fn("DataMover.openSnapshot")(function* (
  persistence: SnapshotPersistence,
  handle: SnapshotAddress,
) {
  const paths = yield* snapshotPaths(persistence.paths, handle);
  return yield* persistence.stateStore
    .open({
      root: { path: AbsolutePath.make(paths.store) },
      key: `${handle.id}.json`,
      schema: SnapshotSidecar,
      version: SNAPSHOT_INFO_VERSION,
      codec: "json",
      onCorrupt: "fail",
      // Migrator receives only older envelopes; the store refuses newer before this runs.
      onVersionMismatch: (raw, version): SnapshotSidecar => {
        if ([1, 2, 3, 4, 5, 6].includes(version)) return Schema.decodeUnknownSync(SnapshotInfo)(raw);
        throw new StateStoreError({
          reason: "version",
          operation: "read-snapshot",
          storedVersion: version,
          supportedVersion: SNAPSHOT_INFO_VERSION,
          remediation: `Snapshot sidecar envelope version ${version} could not be migrated to ${SNAPSHOT_INFO_VERSION}.`,
        });
      },
    })
    .pipe(mapFailures((cause) => stateFailure("open", cause)));
});

const committedSnapshotInfo = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  sidecar: SnapshotSidecar,
  cache: Parameters<typeof liveCheckpointRefs>[2],
) {
  const { nativeRemovalProof: _proof, checkpointRefs, ...snapshot } = sidecar;
  if (checkpointRefs === undefined) return snapshot;
  const live = yield* liveCheckpointRefs(persistence, sidecar, cache);
  return live.length === 0 ? snapshot : { ...snapshot, checkpointRefs: live };
});

export const readSnapshotAt = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  handle: SnapshotAddress,
) {
  const bucket = yield* openSnapshot(persistence, handle);
  const info = yield* bucket.get.pipe(mapFailures((cause) => stateFailure("read-sidecar", cause)));
  if (info === null) return undefined;
  if (
    info.owner.ownerKey !== handle.ownerKey ||
    info.owner.ownerKey !== appIdentityKey("owner", info.owner.appRoot) ||
    info.id !== handle.id ||
    (info.nativeRemovalProof !== undefined && info.native === undefined) ||
    info.store.store !== handle.store.store
  )
    return yield* Effect.fail(stateFailure("read-sidecar", "Snapshot content disagrees with its address."));
  return info;
});

export const readSnapshot = Effect.fn("DataMover.readSnapshot")(function* (
  persistence: SnapshotPersistence,
  handle: SnapshotHandle,
) {
  const info = yield* readSnapshotAt(persistence, handle);
  if (info !== undefined && (info.store.app !== handle.store.app || info.store.scope !== handle.store.scope))
    return yield* Effect.fail(stateFailure("read-sidecar", "Snapshot content disagrees with its address."));
  return info;
});

export const findSnapshotInfo = Effect.fn("DataMover.findSnapshotInfo")(function* (
  persistence: SnapshotPersistence,
  handle: SnapshotHandle,
) {
  const info = yield* readSnapshot(persistence, handle);
  if (info === undefined)
    return yield* Effect.fail(
      new SnapshotNotFoundError({
        message: `Snapshot ${handle.id} was not found.`,
        snapshotId: handle.id,
        store: handle.store.store,
        remediation: "List snapshots and retry with an existing owner-bound handle.",
      }),
    );
  return info;
});

export const readSnapshotDirectory = (path: string) =>
  Effect.tryPromise({
    try: () => readdir(path, { withFileTypes: true }),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      errnoCode(cause) === "ENOENT" ? Effect.succeed([]) : Effect.fail(stateFailure("list", cause)),
    ),
  );

const snapshotMatches = (info: SnapshotInfo, filter: SnapshotFilter): boolean =>
  (filter.id === undefined || info.id === filter.id) &&
  (filter.app === undefined || info.store.app === filter.app) &&
  (filter.store === undefined || info.store.store === filter.store) &&
  (filter.ownerKey === undefined || info.owner.ownerKey === filter.ownerKey) &&
  (filter.repoGroupKey === undefined || info.owner.repoGroupKey === filter.repoGroupKey) &&
  (filter.service === undefined || info.metadata?.service === filter.service) &&
  (filter.scope === undefined || info.store.scope === filter.scope) &&
  (filter.label === undefined || info.label === filter.label) &&
  Object.entries(filter.labels ?? {}).every(([key, value]) => info.labels?.[key] === value) &&
  (filter.createdAfter === undefined ||
    DateTime.toEpochMillis(info.createdAt) > DateTime.toEpochMillis(filter.createdAfter)) &&
  (filter.createdBefore === undefined ||
    DateTime.toEpochMillis(info.createdAt) < DateTime.toEpochMillis(filter.createdBefore));

const scanSnapshotSidecars = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  ownerKey: string,
  filter: SnapshotFilter,
) {
  yield* requireOwnerKey(ownerKey);
  const matches: SnapshotSidecar[] = [];
  const ownerDir = yield* containedSnapshotPath(persistence.paths, [ownerKey]);
  for (const store of yield* readSnapshotDirectory(ownerDir)) {
    if (!store.isDirectory() && !store.isSymbolicLink()) continue;
    const storeDir = yield* containedSnapshotPath(persistence.paths, [ownerKey, store.name]);
    for (const entry of yield* readSnapshotDirectory(storeDir)) {
      if (!entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      const info = yield* readSnapshotAt(persistence, { ownerKey, id, store: { store: store.name } });
      if (info !== undefined && snapshotMatches(info, filter)) matches.push(info);
    }
  }
  return matches;
});

/** A count needs validated sidecars, not proof of which checkpoints still protect them. */
export const countSnapshotSidecars = Effect.fn("DataMover.countSnapshotSidecars")(function* (
  owners: readonly AppIdentity[],
) {
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  let count = 0;
  for (const { ownerKey } of owners) {
    const sidecars = yield* scanSnapshotSidecars(access, ownerKey, {});
    count += new Set(sidecars.map(({ id }) => id)).size;
  }
  return count;
});

export const listSnapshotInfos = Effect.fn("DataMover.listSnapshotInfos")(function* (
  persistence: SnapshotPersistence,
  filter: SnapshotFilter,
) {
  const pruning = yield* SnapshotRetention;
  const root = yield* containedSnapshotPath(persistence.paths, []);
  const owners =
    filter.ownerKey === undefined
      ? (yield* readSnapshotDirectory(root))
          .filter(
            (entry) =>
              ownerDirectoryPattern.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()),
          )
          .map((entry) => entry.name)
      : [filter.ownerKey];
  const infos: SnapshotInfo[] = [];
  const readOwner = Effect.fnUntraced(function* (ownerKey: string) {
    const sidecars = yield* scanSnapshotSidecars(persistence, ownerKey, filter);
    const { pins, holds } = yield* recoveryJournal(persistence, ownerKey);
    for (const info of sidecars) {
      // An interrupted listing-only deletion may already have removed the payload.
      // Do not count it against retention or let pruning resume it from a stale listing.
      if (pruning && (holds(snapshotHandle(info)) || (yield* pendingNativeRemoval(persistence, info))))
        continue;
      infos.push(yield* committedSnapshotInfo(persistence, info, pins));
    }
  });
  for (const ownerKey of owners) {
    const read = readOwner(ownerKey);
    yield* pruning ? read.pipe(withRetentionRead(persistence.stateStore, ownerKey)) : read;
  }
  // Directory order varies by filesystem; listings are oldest first, then by id.
  return infos.toSorted(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
});

export const resolveSnapshotInfo = Effect.fn("DataMover.resolveSnapshotInfo")(function* (
  persistence: SnapshotPersistence,
  reference: string,
  scope: SnapshotFilter,
) {
  // Listings are oldest first, so the last match is the newest. An exact id wins over a label.
  const infos = yield* listSnapshotInfos(persistence, scope);
  const info =
    infos.find((candidate) => candidate.id === reference) ??
    infos.findLast((candidate) => candidate.label === reference);
  if (info !== undefined) return info;
  return yield* Effect.fail(
    new SnapshotNotFoundError({
      message: `Snapshot ${reference} was not found.`,
      snapshotId: reference,
      remediation: "Run `lando db:snapshots` in this scope and retry with an existing id or label.",
    }),
  );
});

export const removeSnapshotArchive = (path: string) =>
  Effect.tryPromise({
    try: () => unlink(path),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      errnoCode(cause) === "ENOENT" ? Effect.void : Effect.fail(stateFailure("remove-archive", cause)),
    ),
  );

export const removeEmptySnapshotDirectories = Effect.fn("DataMover.removeEmptySnapshotDirectories")(
  function* (persistence: SnapshotPersistence, info: SnapshotInfo) {
    const paths = yield* snapshotPaths(persistence.paths, snapshotHandle(info));
    for (const path of [paths.store, paths.owner])
      yield* Effect.tryPromise({
        try: () => rmdir(path),
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) =>
          errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTEMPTY"
            ? Effect.void
            : Effect.fail(stateFailure("remove-directory", cause)),
        ),
      );
  },
);
