import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  publishCheckpoint,
  verifyCheckpointMember,
  withCheckpointCapture,
} from "@lando/data-mover/checkpoints";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { DataMover, type StateBucket, type StateBucketSpec, StateStore } from "@lando/sdk/services";
import { LockHolder } from "@lando/state-store/lock";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { manifest, nativeSnapshot, withCheckpoints } from "./checkpoint-catalog-fixture.ts";

const orderedPair = Effect.gen(function* () {
  const older = yield* nativeSnapshot;
  yield* TestClock.setTime(1000);
  const newer = yield* nativeSnapshot;
  return { older, newer };
}).pipe(Effect.provide(TestClock.layer()));

test("a prune blocked by checkpoint capture reports the holder and wait option without echoing its labels", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const snapshot = yield* nativeSnapshot;
      const mover = f.mover(f.recording, {
        ...f.stateStore,
        withLock: (key, body, options) => f.stateStore.withLock(key, body, { ...options, timeoutMs: 0 }),
      });
      const error = yield* mover
        .pruneSnapshots({ keepLatest: 0 })
        .pipe(
          Effect.flip,
          Effect.forkChild,
          Effect.flatMap(Fiber.join),
          withCheckpointCapture(f.owner),
          Effect.provideService(LockHolder, { command: "untrusted-command", app: "untrusted-app" }),
        );
      expect(error.cause).toBeInstanceOf(StateStoreError);
      expect(error).toMatchObject({
        _tag: "DataTransferError",
        operation: "lock",
        reason: "timeout",
        cause: { reason: "lock", lockFailure: "timeout", ownerPid: process.pid, timeoutMs: 0 },
      });
      expect(error.remediation).toContain("LANDO_LOCK_TIMEOUT_MS");
      expect(error.message).toContain(String(process.pid));
      const diagnostic = taggedErrorJson(error);
      expect(diagnostic.cause).toMatchObject({
        _tag: "StateStoreError",
        operation: "withLock",
        resource: "checkpoint snapshots",
        heldMs: expect.any(Number),
        message: expect.stringContaining(String(process.pid)),
        remediation: expect.stringContaining("LANDO_LOCK_TIMEOUT_MS"),
      });
      expect(JSON.stringify(diagnostic)).not.toContain("untrusted-");
      expect(f.artifacts.has(snapshot.id)).toBe(true);
    }),
  ));

test("a newer member being published cannot displace the last ordinary snapshot", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { older: ordinary, newer: member } = yield* orderedPair;
      const checkpoint = yield* manifest(member);
      const staged = yield* Deferred.make<void>();
      const commit = yield* Deferred.make<void>();
      const publication = yield* publishCheckpoint(checkpoint).pipe(
        Effect.provideService(StateStore, {
          ...f.stateStore,
          open: <A, I>(spec: StateBucketSpec<A, I>) =>
            f.stateStore.open(spec).pipe(
              Effect.map(
                (bucket): StateBucket<A> => ({
                  ...bucket,
                  transition: (change) =>
                    Deferred.succeed(staged, undefined).pipe(
                      Effect.andThen(Deferred.await(commit)),
                      Effect.andThen(bucket.transition(change)),
                    ),
                }),
              ),
            ),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(staged);
      const catalog = yield* DataMover;
      expect((yield* catalog.resolveSnapshot(member.id, {})).checkpointRefs).toBeUndefined();
      const mover = f.mover(f.recording, {
        ...f.stateStore,
        withLock: (key, body, options) =>
          Deferred.succeed(commit, undefined).pipe(Effect.andThen(f.stateStore.withLock(key, body, options))),
      });
      const removed = yield* mover
        .pruneSnapshots({ keepLatest: 1 })
        .pipe(Effect.ensuring(Deferred.succeed(commit, undefined)));

      yield* Fiber.join(publication);
      expect(removed).toEqual([]);
      expect(f.artifacts.has(ordinary.id)).toBe(true);
      expect((yield* verifyCheckpointMember(checkpoint, member)).checkpointRefs).toEqual([checkpoint.id]);
    }),
  ));

test("a pin abandoned without a manifest is neither public nor exempt from ordinary retention", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const mover = yield* DataMover;
      const { older, newer } = yield* orderedPair;
      const info = yield* mover.resolveSnapshot(newer.id, {});
      yield* Effect.promise(() => f.put({ ...info, checkpointRefs: [randomUUID()] }));

      expect((yield* mover.resolveSnapshot(newer.id, {})).checkpointRefs).toBeUndefined();
      expect(yield* mover.pruneSnapshots({ keepLatest: 1 })).toEqual([older.id]);
      expect(yield* mover.pruneSnapshots({ keepLatest: 0 })).toEqual([newer.id]);
    }),
  ));
