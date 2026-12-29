import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  SNAPSHOT_STORE_LABEL,
  STORE_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "@lando/container-runtime/labels";
import { publishCheckpoint } from "@lando/data-mover/checkpoints";
import { recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { sha256Hex } from "@lando/sdk/digest";
import {
  type AppCheckpointInfo,
  ServiceName,
  type SnapshotHandle,
  type VolumeSnapshotRef,
  snapshotHandle,
} from "@lando/sdk/schema";
import { DataMover, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { snapshotStoreIdentity } from "../src/snapshot-paths.ts";
import { runScoped, store, withCatalog } from "./catalog-fixture.ts";

export const nativeSnapshot = Effect.scoped(
  DataMover.use((mover) => mover.snapshot(store, { volumeSnapshot: "native" })),
);
export const otherStore = { ...store, store: "another-database" };

export const manifest = (first: SnapshotHandle, others: readonly SnapshotHandle[] = [], label?: string) =>
  Effect.gen(function* () {
    const mover = yield* DataMover;
    const snapshot = yield* mover.resolveSnapshot(first.id, { ownerKey: first.ownerKey });
    const member = (handle: SnapshotHandle) => ({
      store: handle.store.store,
      service: ServiceName.make("database"),
      handle,
    });
    return {
      id: randomUUID(),
      owner: snapshot.owner,
      dataName: first.store.app,
      createdAt: DateTime.makeUnsafe(0),
      recoveryReason: "manual",
      members: [member(first), ...others.map(member)],
      ...(label === undefined ? {} : { label }),
    } satisfies AppCheckpointInfo;
  });

export type CheckpointFixture = Parameters<Parameters<typeof withCatalog>[0]>[0];

export const recoveryLabels = Effect.fnUntraced(function* (f: CheckpointFixture, ref: VolumeSnapshotRef) {
  const labels: Record<string, string> = {
    [SNAPSHOT_ID_LABEL]: ref.id,
    [SNAPSHOT_STORE_LABEL]: yield* snapshotStoreIdentity(f),
    [PROVIDER_LABEL]: ref.provider,
    [VOLUME_SNAPSHOT_LABEL]: "TRUE",
    [APP_ROOT_LABEL]: f.owner.appRoot,
    [APP_LABEL]: store.app,
    [STORE_LABEL]: store.store,
  };
  return labels;
});

export const recoveryRecord = Effect.fnUntraced(function* (f: CheckpointFixture) {
  const record = (yield* recoveryInventory(f)).records[0];
  if (!record) throw new Error("No recovery data found");
  return record;
});

export const archivedCheckpoint = Effect.fnUntraced(function* (f: CheckpointFixture) {
  const { native: _, ...copy } = f.info();
  const info = { ...copy, digest: sha256Hex("payload") };
  const archive = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), store.store, `${info.id}.tar`);
  yield* Effect.promise(async () => {
    await f.put(info);
    await writeFile(archive, "payload");
  });
  const checkpoint = yield* publishCheckpoint(yield* manifest(snapshotHandle(info)));
  const confirmed = yield* recoveryRecord(f);
  return { archive, info, checkpoint, approval: confirmed.approval };
});

export const withCheckpoints = (
  body: (
    fixture: CheckpointFixture,
  ) => Effect.Effect<void, unknown, DataMover | PathsService | StateStore | RuntimeProviderRegistry>,
) =>
  withCatalog((f) =>
    runScoped(
      body(f).pipe(
        Effect.provideService(DataMover, f.mover()),
        Effect.provideService(PathsService, f.paths),
        Effect.provideService(StateStore, f.stateStore),
        Effect.provideService(RuntimeProviderRegistry, f.registry),
      ),
    ),
  );
