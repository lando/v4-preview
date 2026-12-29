import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withCheckpointCapture } from "@lando/data-mover/checkpoints";
import { DataTransferError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type SnapshotInfo, planAppIdentity, snapshotHandle } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { DateTime, Deferred, Effect, Fiber } from "effect";
import { executeDbCommand } from "../src/run.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";

afterEach(cleanupSqlTestDeps);

test("SQL preview excludes a checkpoint capture that rolls back before pinning its sidecar", async () => {
  const { harness, deps, snapshot, mover, moverForRoot, stateStore } = await makeRetentionTestDeps();
  await Effect.runPromise(
    Effect.gen(function* () {
      const ordinary = yield* snapshot("manual");
      const ready = yield* Deferred.make<void>();
      const rollback = yield* Deferred.make<void>();
      const capture = yield* Effect.gen(function* () {
        const pending = yield* snapshot("manual");
        yield* Deferred.succeed(ready, undefined);
        yield* Deferred.await(rollback);
        yield* mover.removeSnapshot(pending);
      }).pipe(
        withCheckpointCapture(deps.plan.identity),
        Effect.provideService(StateStore, stateStore),
        Effect.forkChild,
      );
      yield* Deferred.await(ready);
      const { listSnapshots } = moverForRoot(harness.root, {
        ...stateStore,
        withLock: (key, body, options) =>
          Deferred.succeed(rollback, undefined).pipe(Effect.andThen(stateStore.withLock(key, body, options))),
      });
      const preview = yield* executeDbCommand(
        { ...deps, listSnapshots },
        { action: "prune", preview: true, keepLatest: 0 },
      ).pipe(Effect.ensuring(Deferred.succeed(rollback, undefined)));
      yield* Fiber.join(capture);
      expect(preview.pruneCandidates).toEqual([ordinary.id]);
    }).pipe(Effect.scoped),
  );
});

const pin = "00000000-0000-4000-8000-000000000000";

const fixture = () => {
  const harness = makeSqlTestDeps({ password: "fixture-password" });
  const owner = planAppIdentity({ root: AbsolutePath.make(harness.root) });
  const snapshots = new Map<string, SnapshotInfo>();
  for (const [index, id] of ["ordinary-old", "ordinary-new", "pinned"].entries()) {
    snapshots.set(id, {
      id,
      owner,
      store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
      digest: `sha256:${id}`,
      sizeBytes: 12,
      createdAt: DateTime.makeUnsafe(index),
      ...(id === "pinned" ? { checkpointRefs: [pin] } : {}),
    });
  }
  return { deps: harness.deps, snapshots };
};

test("SQL preview and confirmed pruning exclude pins before counting ordinary retention slots", async () => {
  const { deps, snapshots } = fixture();
  const mover = {
    ...deps,
    listSnapshots: () => Effect.sync(() => [...snapshots.values()]),
    removeSnapshot: ({ id }: Parameters<typeof deps.removeSnapshot>[0]) =>
      Effect.sync(() => snapshots.delete(id)).pipe(Effect.asVoid),
  };

  const preview = await Effect.runPromise(
    Effect.scoped(
      executeDbCommand(mover, {
        action: "prune",
        preview: true,
        keepLatest: 1,
      }),
    ),
  );
  const confirmed = await Effect.runPromise(
    Effect.scoped(
      executeDbCommand(mover, {
        action: "prune",
        keepLatest: 1,
      }),
    ),
  );

  expect(preview).toMatchObject({ pruneCandidates: ["ordinary-old"], prunedSnapshotIds: [] });
  expect(confirmed).toMatchObject({ pruneCandidates: ["ordinary-old"], prunedSnapshotIds: ["ordinary-old"] });
  expect([...snapshots.keys()]).toEqual(["ordinary-new", "pinned"]);
});

test("a confirmed SQL prune leaves a snapshot pinned between its re-list and locked deletion", async () => {
  const { deps, snapshots } = fixture();
  const mover = {
    ...deps,
    listSnapshots: () => Effect.sync(() => [...snapshots.values()]),
    removeSnapshot: ({ id }: Parameters<typeof deps.removeSnapshot>[0]) =>
      Effect.suspend(() => {
        const snapshot = snapshots.get(id);
        if (snapshot === undefined || id !== "ordinary-old")
          return Effect.sync(() => snapshots.delete(id)).pipe(Effect.asVoid);
        snapshots.set(id, { ...snapshot, checkpointRefs: [pin] });
        return Effect.fail(
          DataTransferError.make({
            operation: "remove-checkpoint-member",
            message: `Snapshot ${id} is referenced by a checkpoint.`,
            remediation: "Remove the checkpoint before deleting this snapshot.",
          }),
        );
      }),
  };

  const confirmed = await Effect.runPromise(
    Effect.scoped(
      executeDbCommand(mover, {
        action: "prune",
        keepLatest: 0,
      }),
    ),
  );

  expect(confirmed).toMatchObject({
    pruneCandidates: ["ordinary-new", "ordinary-old"],
    prunedSnapshotIds: ["ordinary-new"],
  });
  expect([...snapshots.keys()]).toEqual(["ordinary-old", "pinned"]);
});

test("a confirmed SQL prune skips a standalone snapshot held by apps-gc.json between re-list and deletion", async () => {
  const { harness, deps, snapshot, mover } = await makeRetentionTestDeps();
  await Effect.runPromise(
    Effect.gen(function* () {
      const held = yield* snapshot("manual");
      const removable = yield* snapshot("manual");
      const owner = deps.plan.identity;
      const userDataRoot = join(harness.root, "data");
      const journalDir = join(userDataRoot, "checkpoints", owner.ownerKey);
      let wroteHold = false;
      const confirmed = yield* executeDbCommand(
        {
          ...deps,
          listSnapshots: (filter) => mover.listSnapshots(filter),
          removeSnapshot: (handle) =>
            Effect.gen(function* () {
              if (!wroteHold && handle.id === held.id) {
                wroteHold = true;
                yield* Effect.promise(async () => {
                  await mkdir(journalDir, { recursive: true });
                  await writeFile(
                    join(journalDir, "apps-gc.json"),
                    JSON.stringify({
                      version: 1,
                      data: {
                        root: owner.appRoot,
                        dataRoot: userDataRoot,
                        checkpoints: [],
                        snapshots: [held],
                      },
                    }),
                  );
                });
              }
              return yield* mover.removeSnapshot(handle);
            }),
        },
        { action: "prune", keepLatest: 0 },
      );

      expect(wroteHold).toBe(true);
      expect(confirmed.prunedSnapshotIds).toEqual([removable.id]);
      expect((yield* mover.listSnapshots({})).map((info) => snapshotHandle(info).id)).toEqual([held.id]);
    }).pipe(Effect.scoped),
  );
});
