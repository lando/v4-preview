import { expect, test } from "bun:test";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_ROOT_LABEL, SNAPSHOT_ID_LABEL, VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import { listCheckpoints, publishCheckpoint } from "@lando/data-mover/checkpoints";
import { prepareConfirmedRecovery, recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import { DataMover, RuntimeProviderRegistry, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { store } from "./catalog-fixture.ts";
import {
  type CheckpointFixture,
  manifest,
  nativeSnapshot,
  recoveryLabels,
  recoveryRecord,
  withCheckpoints,
} from "./checkpoint-catalog-fixture.ts";

const nativeRecovery = Effect.fnUntraced(function* (f: CheckpointFixture) {
  const handle = yield* nativeSnapshot;
  const checkpoint = yield* publishCheckpoint(yield* manifest(handle));
  const ref = f.artifacts.get(handle.id);
  if (!ref) throw new Error("No native snapshot");
  const labels = yield* recoveryLabels(f, ref);
  const engine = { fingerprint: "recording-engine", endpoint: "unix:///test" };
  const runtime = { engine, labels, hidden: false, switchOnDelete: false, replaceSidecar: false };
  const provider = f.provider({
    inspectVolumeSnapshot: () =>
      Effect.sync(() => ({
        engine: { ...engine },
        status:
          engine.fingerprint === "other" || f.artifacts.get(handle.id)?.id !== ref.id
            ? ("absent" as const)
            : ("present" as const),
      })),
    listVolumeSnapshots: () =>
      Effect.sync(() => {
        const image = f.artifacts.get(handle.id);
        return image && !runtime.hidden ? [{ labels, createdAt: DateTime.makeUnsafe(0), ref: image }] : [];
      }),
    removeVolumeSnapshot: (artifact, options) => {
      expect(options?.startRuntime).toBe(false);
      // A different engine can answer an idempotent DELETE with "not found".
      if (runtime.switchOnDelete)
        return Effect.sync(() => {
          engine.fingerprint = "other";
        });
      if (runtime.replaceSidecar)
        return f.recording
          .removeVolumeSnapshot(artifact, options)
          .pipe(Effect.andThen(Effect.promise(() => f.put({ ...f.info(ref.id), label: "replacement" }))));
      return f.recording.removeVolumeSnapshot(artifact, options);
    },
  });
  const inventory = recoveryRecord(f);
  const prepare = (approval: string) =>
    prepareConfirmedRecovery(f.owner.appRoot, approval, Effect.succeed(true)).pipe(
      Effect.provideService(RuntimeProviderRegistry, {
        ...f.registry,
        select: () => Effect.succeed(provider),
      }),
    );
  const purge = (approval: string) => prepare(approval).pipe(Effect.flatMap(({ remove }) => remove));
  return { checkpoint, ref, runtime, inventory, prepare, purge };
});

test.each([
  "matching",
  "foreign",
  "installation",
  "volume",
  "missing",
  "replaced",
  "hidden",
  "unknown-engine",
])("native purges require the exact labeled artifact before removing the checkpoint (%s)", (scenario) =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { checkpoint, ref, runtime, inventory, purge } = yield* nativeRecovery(f);
      const confirmed = yield* inventory;
      if (scenario === "foreign") runtime.labels[APP_ROOT_LABEL] = AbsolutePath.make(join(f.root, "other"));
      if (scenario === "installation") runtime.labels[LANDO_DATA_ROOT_LABEL] = join(f.root, "other");
      if (scenario === "volume") runtime.labels[VOLUME_OWNER_LABEL] = f.owner.appRoot;
      if (scenario === "missing") f.artifacts.delete(ref.id);
      if (scenario === "replaced") f.artifacts.set(ref.id, { ...ref, digest: "other" });
      if (scenario === "hidden") runtime.hidden = true;
      if (scenario === "unknown-engine") runtime.engine.fingerprint = "";
      if (scenario === "matching") {
        yield* purge(confirmed.approval);
        expect(f.removals).toEqual([ref.id]);
        expect(yield* listCheckpoints(f.owner)).toEqual([]);
      } else {
        expect(yield* purge(confirmed.approval).pipe(Effect.flip)).toMatchObject({
          operation: "verify-snapshot",
        });
        expect(f.removals).toEqual([]);
        expect(yield* listCheckpoints(f.owner)).toEqual([checkpoint]);
      }
    }),
  ),
);

test("native drift during the destroy bracket leaves the checkpoint pinned and the approval unchanged", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { ref, inventory, prepare, checkpoint } = yield* nativeRecovery(f);
      const confirmed = yield* inventory;
      const prepared = yield* prepare(confirmed.approval);
      f.artifacts.set(ref.id, { ...ref, digest: "replacement" });
      expect(yield* prepared.remove.pipe(Effect.flip)).toMatchObject({ operation: "verify-snapshot" });
      expect(f.removals).toEqual([]);
      expect(yield* listCheckpoints(f.owner)).toEqual([checkpoint]);
      expect((yield* inventory).approval).toBe(confirmed.approval);
    }),
  ));

test("a successful delete on another engine cannot unregister a snapshot", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { ref, runtime, inventory, purge } = yield* nativeRecovery(f);
      runtime.switchOnDelete = true;
      expect(yield* purge((yield* inventory).approval).pipe(Effect.flip)).toMatchObject({
        operation: "verify-snapshot",
      });
      expect((yield* inventory).snapshots.map(({ id }) => id)).toEqual([ref.id]);
      expect(f.artifacts.get(ref.id)).toEqual(ref);
    }),
  ));

test("a sidecar replaced during native removal survives cleanup", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { runtime, inventory, purge } = yield* nativeRecovery(f);
      runtime.replaceSidecar = true;
      expect(yield* purge((yield* inventory).approval).pipe(Effect.flip)).toMatchObject({
        operation: "remove-sidecar",
      });
      expect((yield* inventory).snapshots).toMatchObject([{ label: "replacement" }]);
    }),
  ));

const failSidecarRemoval = (base: StateStoreShape): StateStoreShape => ({
  ...base,
  open: (spec) =>
    base.open(spec).pipe(
      Effect.map((bucket) => ({
        ...bucket,
        mutate: (f) =>
          bucket.mutate((current) =>
            f(current).pipe(
              Effect.flatMap((write) =>
                write._tag === "Remove"
                  ? Effect.fail(
                      new StateStoreError({
                        reason: "io",
                        operation: "remove",
                        remediation: "Injected sidecar removal failure.",
                      }),
                    )
                  : Effect.succeed(write),
              ),
            ),
          ),
      })),
    ),
});

test.each(["absent", "retiring", "wrong-engine", "hidden", "replacement", "changed-reference", "relabeled"])(
  "interrupted native cleanup retires only a proven absence on the original engine (%s)",
  (scenario) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { checkpoint, ref, runtime, inventory, purge } = yield* nativeRecovery(f);
        const { native: _, ...copy } = f.info("copy");
        const later = { ...copy, store: { ...store, store: "uploads" }, digest: sha256Hex("payload") };
        const archive = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), later.store.store, "copy.tar");
        yield* Effect.promise(async () => {
          await f.put(later);
          await writeFile(archive, "payload");
          if (scenario === "retiring") {
            const path = join(f.paths.checkpointsDir, f.owner.ownerKey, checkpoint.id);
            await rename(`${path}.json`, `${path}.removing.json`);
          }
        });
        const confirmed = yield* inventory;
        const failure = yield* purge(confirmed.approval).pipe(
          Effect.provideService(StateStore, failSidecarRemoval(f.stateStore)),
          Effect.flip,
        );
        expect(failure).toMatchObject({ operation: "remove-sidecar" });
        expect(f.artifacts.has(ref.id)).toBe(false);
        expect(yield* listCheckpoints(f.owner)).toEqual([]);
        if (scenario === "changed-reference") {
          const snapshot = (yield* inventory).snapshots.find(({ id }) => id === ref.id);
          if (!snapshot) throw new Error("Missing retained sidecar");
          yield* Effect.promise(() =>
            f.put({ ...snapshot, digest: "different", native: { ...ref, digest: "different" } }),
          );
        }
        const remaining = yield* inventory;
        expect(remaining.retirements).toEqual([checkpoint]);
        expect(remaining.snapshots.map(({ id }) => id)).toEqual([ref.id, later.id]);
        const mover = yield* DataMover;
        expect(yield* mover.pruneSnapshots({ keepLatest: 0 })).toEqual([]);
        const listed = yield* mover.listSnapshots({ id: ref.id });
        expect(listed).toHaveLength(1);
        expect(listed[0]).not.toHaveProperty("nativeRemovalProof");
        if (scenario === "wrong-engine") runtime.engine.fingerprint = "other";
        if (scenario === "hidden") {
          f.artifacts.set(ref.id, ref);
          runtime.hidden = true;
        }
        if (scenario === "replacement") f.artifacts.set(ref.id, { ...ref, digest: "other" });
        if (scenario === "relabeled") {
          f.artifacts.set(ref.id, { ...ref, id: "other" });
          runtime.labels[SNAPSHOT_ID_LABEL] = "other";
        }
        if (scenario === "absent" || scenario === "retiring") {
          yield* purge(remaining.approval);
          expect((yield* recoveryInventory(f)).records).toEqual([]);
          expect(yield* Effect.promise(() => Bun.file(archive).exists())).toBe(false);
        } else {
          expect(yield* purge(remaining.approval).pipe(Effect.flip)).toMatchObject({
            operation: "verify-snapshot",
          });
          expect((yield* inventory).approval).toBe(remaining.approval);
          expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
        }
        expect(f.removals).toEqual([ref.id]);
      }),
    ),
);
