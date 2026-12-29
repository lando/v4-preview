import { randomUUID } from "node:crypto";
import { publishCheckpoint } from "@lando/data-mover/checkpoints";
import { snapshotArchivePath, snapshotPaths, sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import {
  type AppliedAppPlan,
  SNAPSHOT_INFO_VERSION,
  SnapshotInfo,
  planAppIdentity,
  planDataId,
  snapshotHandle,
} from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { createAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { alpha, checkpointPlan } from "./checkpoint-plan-fixture.ts";

export const path = "data/example.sqlite";
export const file = sqliteSnapshotStore(path);

// Restore preflight verifies a real pinned archive before the test provider refuses to start SQLite.
export const savedSqliteFile = (plan: AppliedAppPlan) =>
  Effect.gen(function* () {
    const owner = planAppIdentity(plan);
    const dataName = planDataId(plan);
    const paths = yield* PathsService;
    const bytes = yield* Effect.promise(() =>
      new Bun.Archive({ "database.sqlite": "SQLite format 3\0" }).bytes(),
    );
    const info = SnapshotInfo.make({
      owner,
      store: { app: dataName, store: file },
      id: randomUUID(),
      format: "tar",
      digest: sha256Hex(bytes),
      sizeBytes: bytes.byteLength,
      createdAt: DateTime.makeUnsafe(0),
      metadata: { family: "sqlite", service: alpha, path, version: "3.45.1", recoveryReason: "manual" },
    });
    const handle = snapshotHandle(info);
    const archive = yield* snapshotArchivePath(paths, info);
    const { sidecar } = yield* snapshotPaths(paths, handle);
    yield* Effect.promise(() => Bun.write(archive, bytes));
    const record = { version: SNAPSHOT_INFO_VERSION, data: Schema.encodeSync(SnapshotInfo)(info) };
    yield* Effect.promise(() => Bun.write(sidecar, JSON.stringify(record)));
    return yield* publishCheckpoint({
      id: randomUUID(),
      owner,
      dataName,
      createdAt: info.createdAt,
      recoveryReason: "manual",
      members: [{ service: alpha, store: file, handle }],
    });
  });

// Commit real archives and pins while the app still treats the volume as generic data.
export const beforeDeclaration = (plan: AppliedAppPlan, stores: readonly string[]) =>
  Effect.flatMap(RuntimeProviderRegistry, (registry) =>
    createAppCheckpoint({ stores }).pipe(
      Effect.provideService(RuntimeProviderRegistry, {
        ...registry,
        resolveAppliedPlan: () => Effect.succeed(checkpointPlan(plan.root, "volumes")),
      }),
    ),
  );

export const busy = new StateStoreError({
  reason: "lock",
  operation: "withLock",
  lockFailure: "timeout",
  remediation: "Wait for the SQLite command to finish.",
});

export const busyFile = (plan: AppliedAppPlan, store = file) => {
  const key = physicalVolumeLockKey(`sql-sqlite:${planAppIdentity(plan).ownerKey}:${store}`);
  return <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.flatMap(StateStore, (stateStore) =>
      body.pipe(
        Effect.provideService(StateStore, {
          ...stateStore,
          withLock: (lock, effect, options) =>
            lock === key ? Effect.fail(busy) : stateStore.withLock(lock, effect, options),
        }),
      ),
    );
};
