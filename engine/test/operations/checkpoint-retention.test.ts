import { expect, test } from "bun:test";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { DataTransferError } from "@lando/sdk/errors";
import { DataMover, StateStore } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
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

      const retry = await Effect.runPromise(
        provide(pruneAppCheckpoints({ keepLatest: 0, recovery }, () => Effect.die("Already confirmed."))),
      );
      expect(retry.removed).toEqual([pending.id]);
      expect(await snapshots()).toEqual([]);
    }),
);

test("a retirement interrupted before manifest removal never spends a keep-latest slot", () =>
  withApp(async ({ capture, list, paths, provide, snapshots }) => {
    await capture();
    await capture();
    const [retiring, retained] = (await list()).checkpoints;
    if (!retiring || !retained) throw new Error("Expected two checkpoints.");
    const interrupted = await Effect.runPromiseExit(
      provide(
        removeAppCheckpoint({ reference: retiring.id }).pipe(
          Effect.updateService(StateStore, (store) => ({
            ...store,
            open: (spec) =>
              store
                .open(spec)
                .pipe(
                  Effect.map((bucket) =>
                    spec.key === `${retiring.id}.json`
                      ? { ...bucket, transition: () => Effect.interrupt }
                      : bucket,
                  ),
                ),
          })),
        ),
      ),
    );
    expect(Exit.hasInterrupts(interrupted)).toBe(true);
    const journal = join(paths.checkpointsDir, retiring.owner.ownerKey, `${retiring.id}.removing.json`);
    expect(await Bun.file(journal).exists()).toBe(true);
    expect((await list()).checkpoints).toEqual([retiring, retained]);

    const questions: string[] = [];
    const retry = await Effect.runPromise(
      provide(
        pruneAppCheckpoints({ keepLatest: 1 }, (question) =>
          Effect.sync(() => {
            questions.push(question);
          }),
        ),
      ),
    );
    expect((await list()).checkpoints).toEqual([retained]);
    expect(questions).toEqual([]);
    expect(retry.removed).toEqual([retiring.id]);
    expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
      retained.members.map(({ handle }) => handle.id).sort(),
    );
  }));

test.each(["failure", "interrupt"] as const)(
  "prune reports completed removals and the pending member cleanup on %s",
  (fault) =>
    withApp(async ({ capture, list, provide, snapshots }) => {
      await capture();
      await capture();
      const [first, second] = (await list()).checkpoints;
      if (!first || !second) throw new Error("Expected two checkpoints.");
      const refusal = new DataTransferError({
        operation: "removeSnapshot",
        message: "Member is unavailable.",
        remediation: "Retry.",
      });
      const stop = fault === "interrupt" ? Effect.interrupt : Effect.fail(refusal);
      const outcome = await Effect.runPromiseExit(
        provide(
          pruneAppCheckpoints({ keepLatest: 0 }).pipe(
            Effect.updateService(DataMover, (mover) => ({
              ...mover,
              removeSnapshot: (handle) =>
                second.members.some((member) => member.handle.id === handle.id)
                  ? stop
                  : mover.removeSnapshot(handle),
            })),
          ),
        ),
      );
      if (!Exit.isFailure(outcome)) throw new Error("Cleanup failure was lost.");
      const failure = failureOutcomeFromCause(outcome.cause);
      if (fault === "interrupt") expect(Cause.hasInterruptsOnly(outcome.cause)).toBe(true);
      else expect(failure.error).toBe(refusal);
      expect((await list()).checkpoints).toEqual([]);
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        second.members.map(({ handle }) => handle.id).sort(),
      );
      expect(failure.failureContext).toMatchObject({ removed: [first.id], cleanupPending: [second.id] });
    }),
);

test("prune does not pick up a retirement that started during confirmation", () =>
  withApp(async ({ capture, faults, list, provide, snapshots }) => {
    await capture();
    await capture();
    const [newest, older] = (await list()).checkpoints;
    if (!newest || !older) throw new Error("Expected two checkpoints.");
    const result = await Effect.runPromise(
      provide(
        pruneAppCheckpoints({ keepLatest: 1 }, () =>
          Effect.gen(function* () {
            faults.remove = true;
            yield* removeAppCheckpoint({ reference: newest.id }).pipe(Effect.flip);
            faults.remove = false;
          }),
        ),
      ),
    );
    expect(result.removed).toEqual([older.id]);
    expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
      newest.members.map(({ handle }) => handle.id).sort(),
    );
  }));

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
