import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  listCheckpoints,
  preflightSnapshotRemovals,
  publishCheckpoint,
  purgeCheckpointManifests,
} from "@lando/data-mover/checkpoints";
import { prepareConfirmedRecovery, recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { StateStoreError } from "@lando/sdk/errors";
import { type EngineIdentity, SnapshotInfo, type VolumeSnapshotRef, snapshotHandle } from "@lando/sdk/schema";
import {
  DataMover,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { DateTime, Effect, Exit, Schema } from "effect";
import { PreparedSnapshotOwner } from "../src/snapshot-removal.ts";
import {
  type CheckpointFixture,
  manifest,
  recoveryLabels,
  recoveryRecord,
  withCheckpoints,
} from "./checkpoint-catalog-fixture.ts";

const a = { fingerprint: `podman-storage-v1:${"a".repeat(64)}`, endpoint: "unix:///original" };
const b = { fingerprint: `podman-storage-v1:${"b".repeat(64)}`, endpoint: "unix:///original" };
const reconnected = { ...a, endpoint: "unix:///reconnected" };
const legacyEngine = { ...a, fingerprint: "c".repeat(64) };
const external = { ...a, fingerprint: "external-engine" };

const managed = Effect.fnUntraced(function* (
  f: CheckpointFixture,
  source: "capture" | "unbound" | "pre-marker" | "third-party" | "compatible" | "custom-podman",
) {
  const info = f.info();
  const engine = source === "third-party" ? external : a;
  const image = {
    provider:
      source === "third-party" || source === "custom-podman"
        ? "external"
        : source === "compatible"
          ? "docker"
          : "lando",
    format: "native",
    id: info.id,
    digest: `sha256:${"a".repeat(64)}`,
    sizeBytes: info.sizeBytes,
  } as const;
  const native = source === "third-party" ? image : { ...image, engine };
  const snapshot = { ...info, native, digest: native.digest };
  yield* Effect.promise(() => f.put(snapshot));
  const path = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), info.store.store, `${info.id}.json`);
  const labels = yield* recoveryLabels(f, image);
  const absenceChecks: VolumeSnapshotRef[] = [];
  const calls: Parameters<RuntimeProviderShape["removeVolumeSnapshot"]>[] = [];
  const diskAtDelete: unknown[] = [];
  const runtime: {
    inspected: EngineIdentity;
    listed: VolumeSnapshotRef;
    present: boolean;
    interrupt: boolean;
  } = {
    inspected: engine,
    listed: { ...image, engine },
    present: true,
    interrupt: false,
  };
  const provider = f.provider({
    id: image.provider,
    ...(source === "compatible" ? { readEngineIdentity: Effect.succeed(a) } : {}),
    ensureReady: Effect.die("GC must not start a runtime"),
    listVolumeSnapshots: () =>
      Effect.sync(() =>
        runtime.present ? [{ ref: runtime.listed, labels, createdAt: info.createdAt }] : [],
      ),
    inspectVolumeSnapshot: (ref) =>
      Effect.sync(() => {
        if (!runtime.present) absenceChecks.push(ref);
        return {
          engine: runtime.inspected,
          status: runtime.present ? ("present" as const) : ("absent" as const),
        };
      }),
    removeVolumeSnapshot: (ref, options) =>
      Effect.gen(function* () {
        calls.push([ref, options]);
        diskAtDelete.push(JSON.parse(yield* Effect.promise(() => Bun.file(path).text())));
        runtime.present = false;
        if (runtime.interrupt) return yield* Effect.interrupt;
      }),
  });
  const registry = { ...f.registry, select: () => Effect.succeed(provider) };
  const checkpoint = yield* publishCheckpoint(yield* manifest(snapshotHandle(snapshot))).pipe(
    Effect.provideService(RuntimeProviderRegistry, registry),
  );
  if (source !== "capture" && source !== "third-party") {
    const legacy = source === "pre-marker" ? { ...image, engine: legacyEngine } : image;
    yield* Effect.promise(() => f.put({ ...snapshot, native: legacy, checkpointRefs: [checkpoint.id] }));
  }
  const inventory = recoveryRecord(f);
  const prepare = (approval: string) =>
    prepareConfirmedRecovery(f.owner.appRoot, approval, Effect.succeed(true)).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
    );
  const purge = (approval: string) => prepare(approval).pipe(Effect.flatMap(({ remove }) => remove));
  return {
    runtime,
    registry,
    image,
    snapshot,
    path,
    checkpoint,
    inventory,
    prepare,
    purge,
    absenceChecks,
    calls,
    diskAtDelete,
  };
});

test.each([
  ["identical image on B", "capture"],
  ["listed on B", "capture"],
  ["unbound listing", "capture"],
  ["legacy identical image", "unbound"],
  ["legacy absence", "unbound"],
  ["pre-marker identity", "pre-marker"],
  ["compatible unbound", "compatible"],
  ["custom-podman unbound", "custom-podman"],
  ["third-party disagreement", "third-party"],
  ["third-party absence", "third-party"],
] as const)(
  "GC rejects conflicting or missing engine evidence before retiring pins: %s",
  (scenario, source) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { runtime, image, checkpoint, inventory, purge, calls } = yield* managed(f, source);
        if (scenario === "identical image on B") runtime.inspected = b;
        if (scenario === "unbound listing") runtime.listed = image;
        if (scenario === "listed on B" || scenario === "third-party disagreement")
          runtime.listed = { ...image, engine: b };
        if (scenario === "legacy absence" || scenario === "third-party absence") runtime.present = false;
        if (scenario === "pre-marker identity") {
          runtime.inspected = legacyEngine;
          runtime.listed = { ...image, engine: legacyEngine };
        }
        const before = yield* inventory;
        const result = yield* purge(before.approval).pipe(Effect.result);
        expect(calls).toEqual([]);
        expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "verify-snapshot" } });
        if (source !== "capture" && source !== "third-party")
          expect(result).toMatchObject({
            failure: { remediation: expect.stringContaining("Keep the snapshot and its catalog entry") },
          });
        expect(yield* listCheckpoints(f.owner)).toEqual([checkpoint]);
        expect((yield* inventory).approval).toBe(before.approval);
      }),
    ),
);

test.each(["capture", "third-party"] as const)(
  "a changed listing after %s preflight cannot release a checkpoint or bind the sidecar",
  (source) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { runtime, image, inventory, prepare, checkpoint, calls } = yield* managed(f, source);
        const before = yield* inventory;
        const { remove } = yield* prepare(before.approval);
        runtime.listed = { ...image, engine: b };
        expect(yield* remove.pipe(Effect.flip)).toMatchObject({ operation: "verify-snapshot" });
        expect(calls).toEqual([]);
        expect(yield* listCheckpoints(f.owner)).toEqual([checkpoint]);
        expect((yield* inventory).approval).toBe(before.approval);
      }),
    ),
);

test.each(["capture", "third-party"] as const)(
  "GC fails closed if the %s binding and removal proof cannot be persisted",
  (source) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { image, snapshot, inventory, purge, calls } = yield* managed(f, source);
        const failure = yield* purge((yield* inventory).approval).pipe(
          Effect.provideService(StateStore, {
            ...f.stateStore,
            open: (spec) =>
              f.stateStore.open(spec).pipe(
                Effect.map((bucket) =>
                  spec.key !== `${image.id}.json`
                    ? bucket
                    : {
                        ...bucket,
                        mutate: () =>
                          Effect.fail(
                            new StateStoreError({
                              reason: "io",
                              operation: "write",
                              remediation: "Injected proof write failure.",
                            }),
                          ),
                      },
                ),
              ),
          }),
          Effect.flip,
        );
        expect(failure).toMatchObject({ operation: "prepare-removal" });
        expect(calls).toEqual([]);
        const remaining = yield* inventory;
        expect(remaining.snapshots[0]?.native).toEqual(snapshot.native);
        expect(remaining.snapshots[0]).not.toHaveProperty("nativeRemovalProof");
        expect(yield* purge(remaining.approval)).toBe(1);
      }),
    ),
);

test.each(["capture", "third-party"] as const)(
  "GC journals proof before DELETE and checks absence with the %s binding",
  (source) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { runtime, image, inventory, purge, absenceChecks, calls, diskAtDelete } = yield* managed(
          f,
          source,
        );
        const current =
          source === "third-party" ? { ...external, endpoint: reconnected.endpoint } : reconnected;
        runtime.inspected = current;
        if (source === "third-party") runtime.listed = image;
        const bound = { ...image, engine: source === "third-party" ? current : a };
        expect(yield* purge((yield* inventory).approval)).toBe(1);
        expect(calls).toEqual([[bound, { startRuntime: false, expectedEngine: current }]]);
        expect(diskAtDelete).toMatchObject([
          {
            version: 7,
            data: { native: bound, nativeRemovalProof: expect.stringMatching(/^[a-f0-9]{64}$/u) },
          },
        ]);
        expect(absenceChecks.at(-1)).toEqual(bound);
        expect((yield* recoveryInventory(f)).records).toEqual([]);
      }),
    ),
);

test.each(["capture", "third-party"] as const)(
  "interrupted %s removal on A refuses absence on B and recovers on A without a second DELETE",
  (source) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { runtime, image, inventory, purge, checkpoint, calls, absenceChecks } = yield* managed(
          f,
          source,
        );
        const engine = runtime.inspected;
        runtime.interrupt = true;
        const exit = yield* purge((yield* inventory).approval).pipe(Effect.exit);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        runtime.interrupt = false;
        runtime.inspected = b;
        const remaining = yield* inventory;
        expect(yield* purge(remaining.approval).pipe(Effect.flip)).toMatchObject({
          operation: "verify-snapshot",
        });
        expect((yield* inventory).approval).toBe(remaining.approval);
        const mover = yield* DataMover;
        const listed = yield* mover.listSnapshots({});
        expect(listed).toMatchObject([{ native: { ...image, engine }, checkpointRefs: [checkpoint.id] }]);
        expect(listed[0]).not.toHaveProperty("nativeRemovalProof");
        runtime.inspected = { ...engine, endpoint: reconnected.endpoint };
        expect(yield* purge(remaining.approval)).toBe(1);
        expect(absenceChecks.at(-1)?.engine).toEqual(engine);
        expect(calls).toHaveLength(1);
        expect((yield* recoveryInventory(f)).records).toEqual([]);
      }),
    ),
);

test("version 6 sidecars preserve both recording engine and checkpoint protection across GC migration", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { snapshot, path, checkpoint, purge, inventory, diskAtDelete } = yield* managed(f, "capture");
      const pinned = { ...snapshot, checkpointRefs: [checkpoint.id] };
      const data = Schema.encodeSync(SnapshotInfo)(pinned);
      yield* Effect.promise(() => writeFile(path, JSON.stringify({ version: 6, data })));
      const mover = yield* DataMover;
      expect(yield* mover.listSnapshots({})).toEqual([pinned]);
      expect(yield* mover.pruneSnapshots({ keepLatest: 0 })).toEqual([]);
      expect(yield* purge((yield* inventory).approval)).toBe(1);
      expect(diskAtDelete).toMatchObject([{ version: 7, data }]);
    }),
  ));

test.each([
  ["capture", false],
  ["third-party", false],
  ["third-party", true],
] as const)(
  "a separately approved owner purge verifies interrupted GC on the original engine (%s, present %s)",
  (source, present) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { runtime, registry, inventory, purge, calls, snapshot } = yield* managed(f, source);
        const engine = runtime.inspected;
        runtime.interrupt = true;
        expect(Exit.hasInterrupts(yield* purge((yield* inventory).approval).pipe(Effect.exit))).toBe(true);
        runtime.interrupt = false;
        const mover = f.mover(f.recording, f.stateStore, registry);
        const snapshots = yield* mover.listSnapshots({});
        const preflight = preflightSnapshotRemovals({
          snapshots,
          checkpointRoots: [f.owner.appRoot],
          prepare: () => Effect.void,
        }).pipe(Effect.provideService(RuntimeProviderRegistry, registry));
        runtime.inspected = b;
        expect(yield* preflight.pipe(Effect.flip)).toMatchObject({ operation: "inspectVolumeSnapshot" });
        const current = { ...engine, endpoint: reconnected.endpoint };
        runtime.inspected = current;
        runtime.present = present;
        yield* preflight;
        yield* purgeCheckpointManifests(f.owner);
        const older = { ...f.info("older"), createdAt: DateTime.makeUnsafe(-1000) };
        yield* Effect.promise(() => f.put(older));
        expect(yield* mover.pruneSnapshots({ keepLatest: 1 })).toEqual([]);
        yield* mover
          .removeSnapshot(snapshotHandle(snapshot))
          .pipe(Effect.provideService(PreparedSnapshotOwner, snapshot.native.provider));
        expect(calls).toHaveLength(present ? 2 : 1);
        if (present) expect(calls[1]?.[1]).toEqual({ startRuntime: false, expectedEngine: current });
        expect(yield* mover.listSnapshots({})).toEqual([older]);
      }),
    ),
);
