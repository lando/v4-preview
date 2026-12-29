import { expect, test } from "bun:test";
import { copyFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listCheckpointRetirements } from "@lando/data-mover/checkpoints";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { AppCheckpointInfo } from "@lando/sdk/schema";
import { DataMover, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect, Exit, Schema } from "effect";
import {
  pruneAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";

test("prune skips a retirement finished during confirmation and cleans up the next one exactly once", () =>
  withApp(async ({ capture, faults, provide, snapshots }) => {
    const pending = [await capture(), await capture()];
    const selected = await capture();
    faults.remove = true;
    for (const { id: reference } of pending) {
      const failure = await Effect.runPromise(provide(removeAppCheckpoint({ reference })).pipe(Effect.flip));
      expect(failure).toMatchObject({ operation: "removeSnapshot" });
    }
    faults.remove = false;
    // Complete the first retry regardless of the filesystem's directory order.
    const [first, later] = await Effect.runPromise(provide(listCheckpointRetirements(selected.owner)));
    if (!first || !later) throw new Error("Expected two pending retirements.");
    const members = (await snapshots()).map(({ id }) => id).sort();
    const attempts: string[] = [];

    const prune = pruneAppCheckpoints({ keepLatest: 0 }, () =>
      Effect.gen(function* () {
        const peer = yield* removeAppCheckpoint({ reference: first.id });
        expect(peer.removed).toEqual([first.id]);
      }),
    ).pipe(
      Effect.updateService(DataMover, (mover) => ({
        ...mover,
        removeSnapshot: (handle) => {
          attempts.push(handle.id);
          return mover.removeSnapshot(handle);
        },
      })),
    );
    const result = await Effect.runPromise(provide(prune));

    expect(result.removed).toEqual([selected.id, later.id]);
    expect(attempts.sort()).toEqual(members);
    expect(await snapshots()).toEqual([]);
  }));

test("a newly selected prune candidate removed during confirmation still conflicts", () =>
  withApp(async ({ capture, provide }) => {
    const selected = await capture();
    const prune = pruneAppCheckpoints({ keepLatest: 0 }, () =>
      removeAppCheckpoint({ reference: selected.id }).pipe(Effect.asVoid),
    );
    expect(await Effect.runPromise(provide(prune).pipe(Effect.flip))).toMatchObject({
      reason: "manifest-mismatch",
      checkpointId: selected.id,
    });
  }));

test.each(["missing journal", "changed journal", "changed manifest"] as const)(
  "prune refuses to resume a visible checkpoint's retirement with a %s",
  (drift) =>
    withApp(async ({ capture, list, paths, provide, snapshots }) => {
      const pending = await capture();
      const selected = await capture();
      const directory = join(paths.checkpointsDir, pending.owner.ownerKey);
      const journal = join(directory, `${pending.id}.removing.json`);
      const manifest = join(directory, `${pending.id}.json`);
      await copyFile(manifest, journal);
      const replacement = { ...pending, note: "changed during confirmation" };

      const outcome = await Effect.runPromiseExit(
        provide(
          pruneAppCheckpoints({ keepLatest: 0 }, (question) => {
            expect(question).toContain(selected.id);
            expect(question).not.toContain(pending.id);
            return Effect.promise(() => {
              if (drift === "missing journal") return unlink(journal);
              const data = Schema.encodeSync(AppCheckpointInfo)(replacement);
              const path = drift === "changed journal" ? journal : manifest;
              return writeFile(path, JSON.stringify({ version: 2, data }));
            });
          }),
        ),
      );
      if (!Exit.isFailure(outcome)) throw new Error(`Ignored ${drift}.`);
      expect(failureOutcomeFromCause(outcome.cause)).toMatchObject({
        error: { reason: "manifest-mismatch", checkpointId: pending.id },
        failureContext: { removed: [selected.id], cleanupPending: [] },
      });
      expect((await list()).checkpoints).toEqual([drift === "changed manifest" ? replacement : pending]);
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        pending.members.map(({ handle }) => handle.id).sort(),
      );
    }),
);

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

test.each(["failure", "interrupt"] as const)(
  "cleanupPending records a checkpoint whose retirement journal committed before manifest removal (%s)",
  (mode) =>
    withApp(async ({ capture, provide }) => {
      const checkpoint = await capture();
      const fault = Effect.updateService(
        StateStore,
        (store): StateStoreShape => ({
          ...store,
          open: (spec) =>
            store.open(spec).pipe(
              Effect.map((bucket) =>
                spec.key === `${checkpoint.id}.json`
                  ? {
                      ...bucket,
                      transition: (input) =>
                        input.operation === "remove"
                          ? mode === "interrupt"
                            ? Effect.interrupt
                            : Effect.fail(
                                new StateStoreError({
                                  reason: "io",
                                  operation: "remove",
                                  message: "Injected manifest removal failure.",
                                  remediation: "Retry.",
                                }),
                              )
                          : bucket.transition(input),
                    }
                  : bucket,
              ),
            ),
        }),
      );

      const outcome = await Effect.runPromiseExit(
        provide(removeAppCheckpoint({ reference: checkpoint.id }).pipe(fault)),
      );
      if (!Exit.isFailure(outcome)) throw new Error(`Expected manifest removal ${mode}.`);
      expect(failureOutcomeFromCause(outcome.cause)).toMatchObject({
        ...(mode === "failure"
          ? { error: { _tag: "DataTransferError", operation: "checkpoint-write" } }
          : { kind: "none" }),
        failureContext: { removed: [], cleanupPending: [checkpoint.id] },
      });
      expect(
        await Effect.runPromise(
          provide(restoreAppCheckpoint({ reference: checkpoint.id })).pipe(Effect.flip),
        ),
      ).toMatchObject({ _tag: "AppCheckpointRestoreError", reason: "checkpoint-retired" });
    }),
);
