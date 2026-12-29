import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  deleteCheckpoint,
  listCheckpointRetirements,
  listCheckpoints,
  publishCheckpoint,
  purgeCheckpointManifests,
  resolveCheckpointRemoval,
} from "@lando/data-mover/checkpoints";
import { prepareConfirmedRecovery, recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { StateStoreError } from "@lando/sdk/errors";
import { ServiceName, snapshotHandle } from "@lando/sdk/schema";
import { DataMover, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { requireCheckpointNotRetiring } from "../src/checkpoint-verify.ts";
import { RECOVERY_JOURNAL, RECOVERY_JOURNAL_VERSION } from "../src/recovery-journal.ts";
import {
  type CheckpointFixture,
  archivedCheckpoint,
  recoveryRecord as inventory,
  manifest,
  nativeSnapshot,
  withCheckpoints,
} from "./checkpoint-catalog-fixture.ts";

const interrupt = Effect.fnUntraced(function* (f: CheckpointFixture) {
  const { info, archive, checkpoint } = yield* archivedCheckpoint(f);
  const { native: _, ...copy } = f.info("standalone");
  const standalone = {
    ...copy,
    digest: info.digest,
    metadata: {
      service: ServiceName.make("database"),
      volumeInstanceId: "generation",
      family: "postgres",
      imageIdentity: "postgres-image",
      recoveryReason: "restore",
    },
  } as const;
  yield* Effect.promise(async () => {
    await f.put(standalone);
    await writeFile(
      join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), info.store.store, "standalone.tar"),
      "payload",
    );
  });
  const before = yield* inventory(f);
  const file = join(f.paths.checkpointsDir, f.owner.ownerKey, `${checkpoint.id}.json`);
  const returnsAfterRetirement = Effect.promise(async () => {
    if (existsSync(file)) return true;
    await mkdir(f.owner.appRoot);
    return false;
  });
  const missing = Effect.sync(() => !existsSync(f.owner.appRoot));
  const purge = (approval: string) =>
    prepareConfirmedRecovery(f.owner.appRoot, approval, missing).pipe(Effect.flatMap(({ remove }) => remove));
  const prepared = yield* prepareConfirmedRecovery(f.owner.appRoot, before.approval, returnsAfterRetirement);
  expect(yield* prepared.remove.pipe(Effect.flip)).toMatchObject({ operation: "purge-recovery" });
  return { info, archive, checkpoint, standalone, purge, before };
});

test("checkpoint recovery after a folder returns cannot consume a GC retirement", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { archive, checkpoint, before, purge } = yield* interrupt(f);
      for (const entry of yield* listCheckpointRetirements(f.owner)) yield* deleteCheckpoint(entry);
      expect(yield* Effect.promise(() => Bun.file(archive).exists())).toBe(true);
      expect(yield* listCheckpoints(f.owner)).toEqual([]);
      expect(yield* resolveCheckpointRemoval(f.owner, checkpoint.id).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
      });
      expect(yield* deleteCheckpoint(checkpoint).pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      const remaining = yield* inventory(f);
      expect(remaining.retirements).toEqual([checkpoint]);
      expect(yield* purge(remaining.approval).pipe(Effect.flip)).toMatchObject({
        operation: "purge-recovery",
      });
      yield* Effect.promise(() => rmdir(f.owner.appRoot));
      expect(yield* purge(before.approval).pipe(Effect.flip)).toMatchObject({ operation: "purge-recovery" });
      expect(yield* purge(remaining.approval)).toBe(2);
      expect((yield* recoveryInventory(f)).records).toEqual([]);
    }),
  ));

test.each(["manual", "automatic", "direct"])(
  "failed GC protects backups from %s snapshot deletion",
  (action) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const mover = yield* DataMover;
        const { info, standalone } = yield* interrupt(f);
        if (action === "direct") {
          for (const snapshot of [info, standalone])
            expect(yield* mover.removeSnapshot(snapshotHandle(snapshot)).pipe(Effect.result)).toMatchObject({
              _tag: "Failure",
            });
        } else {
          expect(yield* mover.pruneSnapshots({ keepLatest: 0, recovery: action === "automatic" })).toEqual(
            [],
          );
        }
        expect((yield* inventory(f)).snapshots.map(({ id }) => id).sort()).toEqual([info.id, standalone.id]);
      }),
    ),
);

test("repinning a shared member does not clear a failed GC pin as stale", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { info, checkpoint, archive } = yield* interrupt(f);
      const mover = yield* DataMover;
      const shared = yield* publishCheckpoint(yield* manifest(snapshotHandle(info)));
      yield* deleteCheckpoint(shared);
      expect(yield* mover.listSnapshots({ id: info.id })).toMatchObject([
        { checkpointRefs: [checkpoint.id] },
      ]);
      expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
    }),
  ));

test("a separately authorized owner purge can release interrupted GC holds", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { info, standalone } = yield* interrupt(f);
      const mover = yield* DataMover;
      expect(yield* purgeCheckpointManifests(f.owner)).toBe(true);
      for (const snapshot of [info, standalone]) yield* mover.removeSnapshot(snapshotHandle(snapshot));
      expect((yield* recoveryInventory(f)).records).toEqual([]);
    }),
  ));

test("a held standalone snapshot takes no retention slot after the folder returns", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { standalone } = yield* interrupt(f);
      const mover = yield* DataMover;
      yield* Effect.promise(() =>
        f.put({ ...standalone, id: "older", createdAt: DateTime.makeUnsafe(-1000) }),
      );
      expect(yield* mover.pruneSnapshots({ keepLatest: 1, recovery: true })).toEqual([]);
      expect(yield* mover.pruneSnapshots({ keepLatest: 0, recovery: true })).toEqual(["older"]);
    }),
  ));

test("partial retirement holds both shared manifests and an existing removal but not later ordinary jobs", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { info, checkpoint, archive } = yield* archivedCheckpoint(f);
      const shared = yield* publishCheckpoint(yield* manifest(snapshotHandle(info)));
      const ordinary = yield* publishCheckpoint(yield* manifest(snapshotHandle(info)));
      const retire = (id: string) =>
        Effect.promise(async () => {
          const base = join(f.paths.checkpointsDir, f.owner.ownerKey, id);
          await rename(`${base}.json`, `${base}.removing.json`);
        });
      yield* retire(ordinary.id);
      const confirmed = yield* inventory(f);
      const first = confirmed.manifests[0];
      if (!first) throw new Error("No manifest to retire");
      const path = join(f.paths.checkpointsDir, f.owner.ownerKey, `${first.id}.json`);
      const missing = Effect.sync(() => existsSync(path));
      const prepared = yield* prepareConfirmedRecovery(f.owner.appRoot, confirmed.approval, missing);
      expect(yield* prepared.remove.pipe(Effect.flip)).toMatchObject({ operation: "purge-recovery" });
      const later = yield* manifest(yield* nativeSnapshot);
      yield* publishCheckpoint(later);
      yield* retire(later.id);
      for (const entry of yield* listCheckpointRetirements(f.owner)) yield* deleteCheckpoint(entry);
      expect(f.removals).toEqual(later.members.map(({ handle }) => handle.id));
      expect(yield* listCheckpoints(f.owner)).toEqual([]);
      for (const entry of [ordinary, shared, checkpoint]) {
        expect(yield* resolveCheckpointRemoval(f.owner, entry.id).pipe(Effect.flip)).toMatchObject({
          _tag: "AppCheckpointNotFoundError",
        });
        expect(yield* deleteCheckpoint(entry).pipe(Effect.flip)).toMatchObject({
          _tag: "AppCheckpointConflictError",
        });
      }
      expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
      const remaining = yield* inventory(f);
      expect(remaining.manifests).toHaveLength(1);
      expect(new Set(remaining.retirements.map(({ id }) => id))).toEqual(
        new Set([checkpoint.id, shared.id, ordinary.id]),
      );
      const retry = yield* prepareConfirmedRecovery(
        f.owner.appRoot,
        remaining.approval,
        Effect.succeed(true),
      );
      expect(yield* retry.remove).toBe(1);
      expect((yield* recoveryInventory(f)).records).toEqual([]);
    }),
  ));

test("an interrupted final journal removal stays discoverable and retryable without a sidecar or checkpoint", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { native: _, ...standalone } = f.info();
      yield* Effect.promise(() => f.put(standalone));
      const before = yield* inventory(f);
      const storage: StateStoreShape = {
        ...f.stateStore,
        open: (spec) =>
          f.stateStore.open(spec).pipe(
            Effect.map((bucket) => ({
              ...bucket,
              transition: (step) =>
                step.operation === "complete"
                  ? Effect.fail(
                      new StateStoreError({
                        reason: "io",
                        operation: "remove",
                        remediation: "Injected journal unlink failure.",
                      }),
                    )
                  : bucket.transition(step),
            })),
          ),
      };
      const fail = (approval: string) =>
        prepareConfirmedRecovery(f.owner.appRoot, approval, Effect.succeed(true)).pipe(
          Effect.flatMap(({ remove }) => remove),
          Effect.provideService(StateStore, storage),
          Effect.flip,
        );
      expect(yield* fail(before.approval)).toMatchObject({ operation: "checkpoint-gc-journal" });
      const remaining = yield* inventory(f);
      expect(remaining.snapshots).toEqual([]);
      expect(remaining.apps).toEqual(new Set([standalone.store.app]));
      expect(remaining.approval).not.toBe(before.approval);
      expect(yield* fail(remaining.approval)).toMatchObject({ operation: "checkpoint-gc-journal" });
      expect((yield* inventory(f)).apps).toEqual(new Set([standalone.store.app]));
      const retry = yield* prepareConfirmedRecovery(
        f.owner.appRoot,
        remaining.approval,
        Effect.succeed(true),
      );
      expect(yield* retry.remove).toBe(0);
      expect((yield* recoveryInventory(f)).records).toEqual([]);
    }),
  ));

test.each(["held", "unreadable"] as const)(
  "requireCheckpointNotRetiring refuses a visible checkpoint with a %s apps-gc journal",
  (state) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { checkpoint } = yield* archivedCheckpoint(f);
        const journalPath = join(f.paths.checkpointsDir, f.owner.ownerKey, RECOVERY_JOURNAL);
        yield* Effect.promise(() =>
          writeFile(
            journalPath,
            state === "held"
              ? JSON.stringify({
                  version: RECOVERY_JOURNAL_VERSION,
                  data: {
                    root: f.owner.appRoot,
                    dataRoot: f.paths.roots.userDataRoot,
                    checkpoints: [checkpoint],
                    snapshots: [],
                  },
                })
              : "{",
          ),
        );

        const failure = yield* requireCheckpointNotRetiring(checkpoint).pipe(Effect.flip);
        expect(failure).toMatchObject(
          state === "held"
            ? { _tag: "AppCheckpointRestoreError", reason: "checkpoint-retired", checkpointId: checkpoint.id }
            : { _tag: "DataTransferError", operation: "checkpoint-gc-journal" },
        );
      }),
    ),
);
