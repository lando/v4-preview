import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  deleteCheckpoint,
  listCheckpoints,
  publishCheckpoint,
  resolveCheckpoint,
  resolveCheckpointRemoval,
  verifyCheckpointMember,
} from "@lando/data-mover/checkpoints";
import { DataTransferError, StateStoreError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { DataMover, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { DateTime, Deferred, Effect, Fiber } from "effect";
import { readSnapshot } from "../src/snapshot-catalog.ts";
import { store } from "./catalog-fixture.ts";
import { manifest, nativeSnapshot, otherStore, withCheckpoints } from "./checkpoint-catalog-fixture.ts";
import { fixtureVolume } from "./support.ts";

test.each([
  { keepLatest: 0, recovery: false },
  { keepLatest: 1, recovery: false },
  { keepLatest: 0, recovery: true },
  { keepLatest: 1, recovery: true },
])(
  "prune keeps checkpoint members outside the $keepLatest-slot budget (recovery: $recovery)",
  ({ keepLatest, recovery }) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const mover = yield* DataMover;
        const snapshot = (target: typeof store) =>
          Effect.scoped(
            mover.snapshot(target, {
              volumeSnapshot: "native",
              metadata: {
                service: ServiceName.make("database"),
                volumeInstanceId: fixtureVolume(target).identity.generation,
                family: "postgres",
                imageIdentity: "postgres-image",
                recoveryReason: recovery ? "restore" : "manual",
              },
            }),
          );
        const first = yield* snapshot(store);
        const second = yield* snapshot(otherStore);
        const ordinary = yield* snapshot(store);
        const checkpoint = yield* manifest(first, [second]);
        yield* publishCheckpoint(checkpoint);

        const removed = yield* mover.pruneSnapshots({
          filter: { ownerKey: f.owner.ownerKey },
          keepLatest,
          recovery,
          retainSnapshotIds: [first.id],
        });

        expect(removed).toEqual(keepLatest === 0 ? [ordinary.id] : []);
        expect(new Set(f.artifacts.keys())).toEqual(
          new Set(keepLatest === 0 ? [first.id, second.id] : [first.id, second.id, ordinary.id]),
        );
        const directRemoval = yield* mover.removeSnapshot(first).pipe(Effect.flip);
        expect(directRemoval).toMatchObject({ operation: "remove-checkpoint-member" });
      }),
    ),
);

test("prune selected before publication skips the candidate after the checkpoint commits", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const handle = yield* nativeSnapshot;
      const checkpoint = yield* manifest(handle);
      const selected = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const delayedRemoval: StateStoreShape = {
        ...f.stateStore,
        withLock: (key, effect, options) =>
          options?.mode === "shared"
            ? f.stateStore.withLock(key, effect, options)
            : Deferred.succeed(selected, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(f.stateStore.withLock(key, effect, options)),
              ),
      };
      const prune = yield* f
        .mover(f.recording, delayedRemoval)
        .pruneSnapshots({ keepLatest: 0 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(selected);
      yield* publishCheckpoint(checkpoint);
      yield* Deferred.succeed(resume, undefined);

      expect(yield* Fiber.join(prune)).toEqual([]);
      expect((yield* verifyCheckpointMember(checkpoint, handle)).id).toBe(handle.id);
    }),
  ));

test.each(["complete", "native sidecar stranded", "archive sidecar stranded"] as const)(
  "prune before the publication lock (%s) prevents a broken checkpoint and clears earlier pins",
  (scenario) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const mover = yield* DataMover;
        const first = yield* nativeSnapshot;
        const second =
          scenario !== "archive sidecar stranded"
            ? yield* Effect.scoped(mover.snapshot(otherStore, { volumeSnapshot: "native" }))
            : yield* Effect.promise(async () => {
                const archive = "contents";
                const info = {
                  id: "copy",
                  owner: f.owner,
                  store: otherStore,
                  createdAt: DateTime.makeUnsafe(0),
                  digest: new Bun.CryptoHasher("sha256").update(archive).digest("hex"),
                  sizeBytes: archive.length,
                };
                await f.put(info);
                await writeFile(
                  join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), otherStore.store, "copy.tar"),
                  archive,
                );
                return { id: info.id, ownerKey: f.owner.ownerKey, store: otherStore };
              });
        const checkpoint = yield* manifest(first, [second]);
        const failedUnlink = Effect.fail(
          new StateStoreError({ reason: "io", operation: "remove", remediation: "Injected failure." }),
        );
        const failedRemoval: StateStoreShape = {
          ...f.stateStore,
          open: (spec) =>
            f.stateStore.open(spec).pipe(
              Effect.map((bucket) => ({
                ...bucket,
                remove: failedUnlink,
                mutate: (update) =>
                  bucket.mutate((current) =>
                    update(current).pipe(
                      Effect.flatMap((write) =>
                        write._tag === "Remove" ? failedUnlink : Effect.succeed(write),
                      ),
                    ),
                  ),
              })),
            ),
        };
        const policy = { filter: { id: second.id }, keepLatest: 0 };
        const prune = Effect.gen(function* () {
          if (scenario === "complete") {
            expect(yield* mover.pruneSnapshots(policy)).toEqual([second.id]);
          } else {
            expect(
              yield* f.mover(f.recording, failedRemoval).pruneSnapshots(policy).pipe(Effect.flip),
            ).toMatchObject({ operation: "remove-sidecar" });
            expect((yield* mover.listSnapshots({ id: second.id })).map(({ id }) => id)).toEqual([second.id]);
          }
        });
        let pruned = false;
        const delayedPublication: StateStoreShape = {
          ...f.stateStore,
          withLock: (key, body, options) =>
            Effect.gen(function* () {
              if (!pruned) {
                yield* prune.pipe(Effect.orDie);
                pruned = true;
              }
              return yield* f.stateStore.withLock(key, body, options);
            }),
        };
        expect(
          yield* publishCheckpoint(checkpoint).pipe(
            Effect.provideService(StateStore, delayedPublication),
            Effect.result,
          ),
        ).toMatchObject({
          _tag: "Failure",
          failure:
            scenario === "complete"
              ? { _tag: "SnapshotNotFoundError", snapshotId: second.id }
              : { _tag: "AppCheckpointConflictError", reason: "member-integrity" },
        });
        expect(yield* listCheckpoints(f.owner)).toEqual([]);
        const sidecar = yield* readSnapshot(f, first);
        expect(sidecar).toMatchObject({ id: first.id });
        expect(sidecar?.checkpointRefs).toBeUndefined();
      }),
    ),
);

test("a durable retirement retries the last shared member without relisting the deleted manifest", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const mover = yield* DataMover;
      const handle = yield* nativeSnapshot;
      const first = yield* manifest(handle, [], "same");
      const second = yield* manifest(handle, [], "same");
      yield* publishCheckpoint(first);
      yield* publishCheckpoint(second);
      expect(yield* resolveCheckpoint(f.owner, "same").pipe(Effect.flip)).toMatchObject({
        _tag: "AppCheckpointConflictError",
      });
      yield* deleteCheckpoint(first);
      expect((yield* verifyCheckpointMember(second, handle)).checkpointRefs).toEqual([second.id]);
      const failed = DataTransferError.make({
        message: "Provider offline",
        operation: "removeVolumeSnapshot",
        remediation: "Restore provider access and retry.",
      });
      expect(
        yield* deleteCheckpoint(second).pipe(
          Effect.provideService(DataMover, { ...mover, removeSnapshot: () => Effect.fail(failed) }),
          Effect.flip,
        ),
      ).toBe(failed);

      expect(yield* listCheckpoints(f.owner)).toEqual([]);
      expect(f.artifacts.has(handle.id)).toBe(true);
      yield* deleteCheckpoint(yield* resolveCheckpointRemoval(f.owner, second.id));
      expect(f.artifacts.has(handle.id)).toBe(false);
    }),
  ));

test("retrying checkpoint publication replaces a pin stranded before a manifest commit", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const mover = yield* DataMover;
      const handle = yield* nativeSnapshot;
      const info = yield* mover.resolveSnapshot(handle.id, { ownerKey: f.owner.ownerKey });
      const abandoned = randomUUID();
      yield* Effect.promise(() => f.put({ ...info, checkpointRefs: [abandoned] }));
      const checkpoint = yield* manifest(handle);

      yield* publishCheckpoint(checkpoint);

      expect((yield* verifyCheckpointMember(checkpoint, handle)).checkpointRefs).toEqual([checkpoint.id]);
    }),
  ));

test("preflight rejects same-size archive corruption before restoring a member", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const info = {
        id: "archive",
        owner: f.owner,
        store,
        createdAt: DateTime.makeUnsafe(0),
        digest: new Bun.CryptoHasher("sha256").update("good").digest("hex"),
        sizeBytes: 4,
      };
      yield* Effect.promise(() => f.put(info));
      const handle = { id: info.id, ownerKey: f.owner.ownerKey, store };
      const archive = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), store.store, "archive.tar");
      yield* Effect.promise(() => writeFile(archive, "good"));
      const checkpoint = yield* publishCheckpoint(yield* manifest(handle));
      expect((yield* verifyCheckpointMember(checkpoint, handle)).digest).toBe(info.digest);

      yield* Effect.promise(() => writeFile(archive, "evil"));

      expect(yield* verifyCheckpointMember(checkpoint, handle).pipe(Effect.flip)).toMatchObject({
        _tag: "AppCheckpointRestoreError",
        reason: "member-integrity",
      });
    }),
  ));
