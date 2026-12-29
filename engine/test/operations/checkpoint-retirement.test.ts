import { expect, test } from "bun:test";
import { copyFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import {
  pruneAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";

test("a prune cannot retire an unconfirmed manifest after its journal disappears", () =>
  withApp(async ({ capture, list, paths, provide, snapshots }) => {
    const pending = await capture();
    const selected = await capture();
    const directory = join(paths.checkpointsDir, pending.owner.ownerKey);
    const journal = join(directory, `${pending.id}.removing.json`);
    await copyFile(join(directory, `${pending.id}.json`), journal);

    const outcome = await Effect.runPromiseExit(
      provide(
        pruneAppCheckpoints({ keepLatest: 0 }, (question) => {
          expect(question).toContain(selected.id);
          expect(question).not.toContain(pending.id);
          return Effect.promise(() => unlink(journal));
        }),
      ),
    );
    if (!Exit.isFailure(outcome)) throw new Error("Missing retirement journal was ignored.");
    expect(failureOutcomeFromCause(outcome.cause)).toMatchObject({
      error: { reason: "manifest-mismatch", checkpointId: pending.id },
      failureContext: { removed: [selected.id], cleanupPending: [] },
    });
    expect((await list()).checkpoints).toEqual([pending]);
    expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
      pending.members.map(({ handle }) => handle.id).sort(),
    );
  }));

test.each(["capture", "restore"] as const)(
  "an unrelated %s succeeds while a prior checkpoint retirement cannot remove its members",
  (operation) =>
    withApp(async ({ faults, provide, capture, list, snapshots }) => {
      const retired = await capture();
      const retained = await capture();
      faults.remove = true;
      const retire = removeAppCheckpoint({ reference: retired.id });
      const retirement = await Effect.runPromise(provide(retire).pipe(Effect.flip));
      expect(retirement).toMatchObject({ _tag: "DataTransferError", operation: "removeSnapshot" });

      const created =
        operation === "capture"
          ? await capture()
          : (await Effect.runPromise(provide(restoreAppCheckpoint({ reference: retained.id })))).recovery;

      if (created === undefined) throw new Error("Restore did not capture a recovery checkpoint.");
      const activeIds = [retained.id, created.id].sort();
      expect((await list()).checkpoints.map(({ id }) => id).sort()).toEqual(activeIds);
      const prune = pruneAppCheckpoints({ keepLatest: activeIds.length });
      expect(await Effect.runPromise(provide(prune).pipe(Effect.flip))).toMatchObject({
        _tag: "DataTransferError",
        operation: "removeSnapshot",
      });
      faults.remove = false;
      await Effect.runPromise(provide(prune));
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        [...retained.members, ...created.members].map(({ handle }) => handle.id).sort(),
      );
    }),
);

test.each(["pending", "unreadable"] as const)(
  "restore refuses a checkpoint with a %s retirement journal without cleaning up its members",
  (state) =>
    withApp(async ({ capture, provide, paths, snapshots, runtimes }) => {
      const checkpoint = await capture();
      const before = await runtimes();
      const directory = join(paths.checkpointsDir, checkpoint.owner.ownerKey);
      const journal = join(directory, `${checkpoint.id}.removing.json`);
      if (state === "pending") await copyFile(join(directory, `${checkpoint.id}.json`), journal);
      else await writeFile(journal, "{");

      const failure = await Effect.runPromise(
        provide(restoreAppCheckpoint({ reference: checkpoint.id })).pipe(Effect.flip),
      );

      expect(failure).toMatchObject(
        state === "pending"
          ? { _tag: "AppCheckpointRestoreError", reason: "checkpoint-retired" }
          : { _tag: "DataTransferError", operation: "checkpoint-read" },
      );
      expect(await runtimes()).toEqual(before);
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        checkpoint.members.map(({ handle }) => handle.id).sort(),
      );
    }),
);
