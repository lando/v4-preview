import { afterEach, expect, test } from "bun:test";
import { DataTransferError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type SnapshotInfo, planAppIdentity } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import { executeDbCommand } from "../src/run.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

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
