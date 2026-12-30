import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { snapshotArchivePath } from "@lando/data-mover/snapshot-paths";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { CommandConfirmationError } from "@lando/sdk/errors";
import { EventService } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import {
  createAppCheckpoint,
  pruneAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";

test("a failed second capture removes the first snapshot and resumes the same shared-store holders", () =>
  withApp(async ({ faults, provide, runtimes, list, snapshots }) => {
    const before = await runtimes();
    faults.export = storeB;

    const result = await Effect.runPromiseExit(provide(createAppCheckpoint()));

    if (!Exit.isFailure(result)) throw new Error("The second volume capture was not rejected.");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      reason: "checkpoint-capture",
      cause: { cause: { operation: "exportVolume" } },
    });
    expect(await runtimes()).toEqual(before);
    expect(await list()).toEqual({ checkpoints: [] });
    expect(await snapshots()).toEqual([]);
  }));

test("a damaged unselected member refuses a filtered restore before suspending any writers", () =>
  withApp(async ({ capture, provide, runtimes, snapshots, paths, list, faults }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    const snapshot = (await snapshots()).find(({ store }) => store.store === storeB);
    if (snapshot === undefined) throw new Error("Fixture has no snapshot to corrupt.");
    const archive = await Effect.runPromise(snapshotArchivePath(paths, snapshot));
    await writeFile(archive, "corrupt archive");
    faults.denySuspend = true;

    const result = await Effect.runPromiseExit(
      provide(
        restoreAppCheckpoint({
          reference: checkpoint.id,
          services: [alpha],
        }),
      ),
    );

    if (!Exit.isFailure(result)) throw new Error("Restore accepted a damaged checkpoint.");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({ reason: "member-integrity" });
    expect(await runtimes()).toEqual(before);
    expect((await list()).checkpoints.map(({ id }) => id)).toEqual([checkpoint.id]);
  }));

test("a partial restore leaves all affected holders stopped with its recovery checkpoint", () =>
  withApp(async ({ faults, capture, provide, runtimes, list, routes }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    faults.import = storeB;

    const result = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: checkpoint.id })));

    if (!Exit.isFailure(result)) throw new Error("Fixture wanted the second restore to fail.");
    const [recovery] = (await list()).checkpoints.filter(
      ({ recoveryReason }) => recoveryReason === "pre-restore",
    );
    if (recovery === undefined) throw new Error("Restore did not retain a recovery checkpoint.");
    const failure = failureOutcomeFromCause(result.cause);
    expect(failure.error).toMatchObject({
      reason: "restore-incomplete",
      checkpointId: checkpoint.id,
      recoveryCheckpointId: recovery.id,
      remediation: expect.stringContaining(`lando app:checkpoint:restore ${recovery.id}`),
    });
    expect(failure).toMatchObject({
      failureContext: { restored: [storeA], stoppedServices: [alpha, peer, beta] },
      additionalErrors: [],
    });
    expect(await runtimes()).toEqual(before.map((runtime) => ({ ...runtime, status: "exited" })));
    expect(await routes()).toEqual([]);
  }));

test("a restore that fails while staging the first member resumes the same holders", () =>
  withApp(async ({ faults, capture, provide, runtimes, list }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    faults.import = storeA;

    const result = await Effect.runPromiseExit(
      provide(
        restoreAppCheckpoint({
          reference: checkpoint.id,
          noSnapshot: true,
        }),
      ),
    );

    if (!Exit.isFailure(result)) throw new Error("Fixture staging failure was not reported.");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      reason: "restore-preparation",
      checkpointId: checkpoint.id,
    });
    expect(await runtimes()).toEqual(before);
    expect((await list()).checkpoints.map(({ id }) => id)).toEqual([checkpoint.id]);
  }));

test.each(["prune", "exact remove", "declined remove", "label remove"] as const)(
  "%s after an interrupted checkpoint retirement",
  (retry) =>
    withApp(async ({ faults, provide, list, snapshots }) => {
      const label = "interrupted";
      const checkpoint = await Effect.runPromise(provide(createAppCheckpoint({ label })));
      faults.remove = true;
      const interrupted = await Effect.runPromiseExit(
        provide(removeAppCheckpoint({ reference: checkpoint.id })),
      );
      if (!Exit.isFailure(interrupted)) throw new Error("The interrupted retirement was not reported.");
      faults.remove = false;

      expect(await list()).toEqual({ checkpoints: [] });
      const memberIds = checkpoint.members.map(({ handle }) => handle.id).sort();
      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(memberIds);

      if (retry === "prune") {
        await Effect.runPromise(provide(pruneAppCheckpoints({ keepLatest: 0 })));
      } else {
        const decline = new CommandConfirmationError({
          message: "Declined.",
          remediation: "Confirm the removal to retry.",
          reason: "declined",
          commandId: "app:checkpoint:remove",
          flag: "yes",
        });
        const reference = retry === "label remove" ? label : checkpoint.id;
        const outcome = await Effect.runPromise(
          provide(
            removeAppCheckpoint({ reference }, () =>
              retry === "declined remove" ? Effect.fail(decline) : Effect.void,
            ),
          ).pipe(Effect.result),
        );
        if (retry === "declined remove")
          expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "CommandConfirmationError" } });
        else if (retry === "label remove")
          expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "AppCheckpointNotFoundError" } });
        else expect(outcome).toMatchObject({ _tag: "Success", success: { removed: [checkpoint.id] } });
      }

      expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
        retry === "declined remove" || retry === "label remove" ? memberIds : [],
      );
    }),
);

test.each(["scratch", "global"] as const)("a %s owner cannot capture or restore a checkpoint", (kind) =>
  withApp(async ({ capture, provide, runtimes, list, faults }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    faults.ownerKind = kind;

    const creation = await Effect.runPromiseExit(provide(createAppCheckpoint()));
    const restore = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: checkpoint.id })));

    for (const result of [creation, restore]) {
      if (result._tag !== "Failure") throw new Error(`The ${kind} checkpoint should have been refused.`);
      expect(failureOutcomeFromCause<unknown>(result.cause).error).toMatchObject({
        reason: "unsupported-app-kind",
      });
    }
    expect(await runtimes()).toEqual(before);
    expect((await list()).checkpoints.map(({ id }) => id)).toEqual([checkpoint.id]);
  }),
);

test("readiness failure after resuming does not undo a completed restore or drop its recovery checkpoint", () =>
  withApp(async ({ faults, capture, provide, list, runtimes }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    faults.notReady = true;

    const result = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: checkpoint.id })));

    if (!Exit.isFailure(result)) throw new Error("Restore reported success although readiness failed.");
    const [recovery] = (await list()).checkpoints.filter(
      ({ recoveryReason }) => recoveryReason === "pre-restore",
    );
    if (recovery === undefined) throw new Error("Restore did not retain a recovery checkpoint.");
    const failure = failureOutcomeFromCause(result.cause);
    expect(failure.error).toMatchObject({
      reason: "resume-failed",
      recoveryCheckpointId: recovery.id,
      cause: { _tag: "ServiceNotReadyError", service: alpha },
    });
    expect(failure.failureContext?.restored).toEqual([storeA, storeB]);
    expect(await runtimes()).toEqual(before);
  }));

test("an explicit restore emits only its own recovery events, not events for its automatic capture", () =>
  withApp(async ({ provide, capture }) => {
    const checkpoint = await capture();

    const result = await Effect.runPromise(
      provide(
        Effect.gen(function* () {
          const events = yield* EventService;
          const restored = yield* restoreAppCheckpoint({ reference: checkpoint.id });
          return {
            restored,
            create: yield* events.query("pre-checkpoint-create"),
            restore: yield* events.query("post-checkpoint-restore"),
          };
        }),
      ),
    );

    expect(result.restored.recovery?.recoveryReason).toBe("pre-restore");
    expect(result.create).toEqual([]);
    expect(result.restore.map(({ outcome }) => outcome)).toEqual(["success"]);
  }));
