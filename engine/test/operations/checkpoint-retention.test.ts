import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  createAppCheckpoint,
  pruneAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";

test.each([false, true])(
  "keep-zero removes only the selected checkpoints and snapshots (recovery: %s)",
  (recovery) =>
    withApp(async ({ capture, provide, list, snapshots }) => {
      const manual = await capture();
      const restore = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: manual.id })));
      if (restore.recovery === undefined) throw new Error("Expected a pre-restore checkpoint.");
      const retained = recovery ? manual : restore.recovery;
      const selected = recovery ? restore.recovery : manual;

      const result = await Effect.runPromise(
        provide(pruneAppCheckpoints(recovery ? { keepLatest: 0, recovery } : { keepLatest: 0 })),
      );

      expect(result.removed).toEqual([selected.id]);
      expect((await list()).checkpoints.map(({ id }) => id)).toEqual([retained.id]);
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        retained.members.map(({ handle }) => handle.id).sort(),
      );
    }),
);

test.each([false, true])(
  "prune retries interrupted removals only in its own bucket (recovery: %s)",
  (recovery) =>
    withApp(async ({ capture, faults, provide, snapshots }) => {
      const manual = await capture();
      const restore = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: manual.id })));
      if (restore.recovery === undefined) throw new Error("Expected a pre-restore checkpoint.");
      const pending = recovery ? restore.recovery : manual;
      const other = recovery ? manual : restore.recovery;
      faults.remove = true;
      const interrupted = await Effect.runPromise(
        provide(removeAppCheckpoint({ reference: pending.id })).pipe(Effect.flip),
      );
      expect(interrupted).toMatchObject({ operation: "removeSnapshot" });
      faults.remove = false;

      const result = await Effect.runPromise(
        provide(pruneAppCheckpoints({ keepLatest: 0, recovery: !recovery })),
      );
      expect(result.removed).toEqual([other.id]);
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        pending.members.map(({ handle }) => handle.id).sort(),
      );

      await Effect.runPromise(provide(pruneAppCheckpoints({ keepLatest: 0, recovery })));
      expect(await snapshots()).toEqual([]);
    }),
);

test("prune counts only manual captures and never expands its selection after confirmation", () =>
  withApp(async ({ capture, provide, list }) => {
    const older = await capture();
    const newest = await capture();
    const restore = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: newest.id })));
    if (restore.recovery === undefined) throw new Error("Expected a pre-restore checkpoint.");

    const result = await Effect.runPromise(
      provide(
        pruneAppCheckpoints({ keepLatest: 1 }, (question) => {
          expect(question).toContain(older.id);
          expect(question).not.toContain(newest.id);
          return createAppCheckpoint({ label: "during-confirmation" }).pipe(Effect.asVoid);
        }),
      ),
    );

    expect(result.removed).toEqual([older.id]);
    expect((await list()).checkpoints.map(({ label, id }) => label ?? id).sort()).toEqual(
      [newest.id, restore.recovery.id, "during-confirmation"].sort(),
    );
  }));
