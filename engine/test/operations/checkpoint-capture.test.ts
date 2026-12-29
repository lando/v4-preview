import { expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ServiceReadiness, type StateBucket, type StateBucketSpec, StateStore } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";

test("all selected writers stay stopped through both PostgreSQL and shared volume capture", () =>
  withApp(async ({ capture, exports, runtimes, snapshots }) => {
    const before = await runtimes();
    await capture();
    expect(exports).toEqual([
      { store: storeB, running: [] },
      { store: storeA, running: [] },
    ]);
    expect((await snapshots()).find(({ store }) => store.store === storeB)?.metadata).toMatchObject({
      family: "postgres",
      version: "16.4",
      imageIdentity: "fixture-image",
    });
    expect(await runtimes()).toEqual(before);
  }, "postgres"));

test("a filtered capture leaves the unselected database running and the idle holder stopped", () =>
  withApp(async ({ provide, exports, runtimes, stop }) => {
    await stop(peer);
    const before = await runtimes();
    await Effect.runPromise(provide(createAppCheckpoint({ services: [peer] })));
    expect(exports).toEqual([{ store: storeA, running: [beta] }]);
    expect(await runtimes()).toEqual(before);
  }, "postgres"));

test("interruption during the second export rolls back the SQL snapshot and resumes only running holders", () =>
  withApp(async ({ provide, faults, exports, runtimes, snapshots, list, stop }) => {
    await stop(peer);
    const before = await runtimes();
    faults.interrupt = storeA;
    const result = await Effect.runPromiseExit(provide(createAppCheckpoint()));
    if (!Exit.isFailure(result)) throw new Error("Interrupted capture succeeded.");
    expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
    expect(exports).toEqual([
      { store: storeB, running: [] },
      { store: storeA, running: [] },
    ]);
    expect(await snapshots()).toEqual([]);
    expect(await list()).toEqual({ checkpoints: [] });
    expect(await runtimes()).toEqual(before);
  }, "postgres"));

test.each(["stop", "remove"] as const)(
  "a database left offline by %s stays offline and uses its version record",
  (disposition) =>
    withApp(async ({ capture, runtimes, snapshots, stop }) => {
      await stop(beta, disposition);
      const before = await runtimes();
      await capture();
      const database = (await snapshots()).find(({ store }) => store.store === storeB);
      expect(database?.metadata).toMatchObject({
        family: "postgres",
        dataVersion: { source: "record", series: "16" },
        ...(disposition === "remove" ? { capture: "offline-volume" } : { imageIdentity: "fixture-image" }),
      });
      expect(database?.metadata?.version).toBeUndefined();
      expect(await runtimes()).toEqual(before);
    }, "postgres"),
);

test("a writer restarting during the last export prevents publication and rolls back every member", () =>
  withApp(async ({ faults, provide, runtimes, snapshots, list, exports }) => {
    const before = await runtimes();
    faults.restartOnExport = storeA;
    const result = await Effect.runPromiseExit(provide(createAppCheckpoint()));
    if (!Exit.isFailure(result)) throw new Error("Capture ignored a restarted writer.");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({ reason: "holder-not-quiet" });
    expect(exports.map(({ store }) => store)).toEqual([storeB, storeA]);
    expect(await snapshots()).toEqual([]);
    expect(await list()).toEqual({ checkpoints: [] });
    expect(await runtimes()).toEqual(before);
  }, "postgres"));

test.each(["resume", "readiness"] as const)(
  "%s failure after publication identifies the saved checkpoint and retains every member",
  (phase) =>
    withApp(async ({ faults, provide, runtimes, snapshots, list }) => {
      const before = await runtimes();
      if (phase === "resume") faults.resume = beta;
      faults.notReady = phase === "readiness";

      const result = await Effect.runPromiseExit(provide(createAppCheckpoint()));

      if (!Exit.isFailure(result)) throw new Error(`Capture ignored a ${phase} failure.`);
      const { checkpoints } = await list();
      expect(checkpoints).toHaveLength(1);
      const [saved] = checkpoints;
      if (saved === undefined) throw new Error("Lost the published checkpoint.");
      const failure = failureOutcomeFromCause(result.cause);
      expect(failure.error).toMatchObject({
        _tag: "AppCheckpointConflictError",
        reason: "resume-failed",
        checkpointId: saved.id,
        remediation: expect.stringContaining("lando start"),
        cause:
          phase === "resume"
            ? { cause: { _tag: "ProviderUnavailableError", operation: "resume" } }
            : { _tag: "ServiceNotReadyError", service: alpha },
      });
      expect(failure.error).not.toHaveProperty("recoveryCheckpointId");
      expect(failure.error).not.toHaveProperty("undoCommand");
      expect(saved.members.map(({ store }) => store).sort()).toEqual([storeA, storeB]);
      expect(saved.members.map(({ handle }) => handle.id).sort()).toEqual(
        (await snapshots()).map(({ id }) => id).sort(),
      );
      expect(await runtimes()).toEqual(
        before.map((runtime) =>
          phase === "resume" && runtime.service === beta ? { ...runtime, status: "exited" } : runtime,
        ),
      );
    }, "postgres"),
);

test("a failed export stays primary when readiness also fails before a checkpoint was saved", () =>
  withApp(async ({ faults, provide, list, snapshots }) => {
    faults.export = storeB;
    faults.notReady = true;

    const result = await Effect.runPromiseExit(provide(createAppCheckpoint()));

    if (!Exit.isFailure(result)) throw new Error("Capture ignored a failed export.");
    const failure = failureOutcomeFromCause(result.cause);
    expect(failure.error).toMatchObject({
      reason: "checkpoint-capture",
      cause: { cause: { operation: "exportVolume" } },
    });
    expect(failure.error).not.toHaveProperty("checkpointId");
    expect(failure.failureContext?.checkpointId).toBeUndefined();
    expect(failure.additionalErrors).toMatchObject([
      { role: "cleanup", error: { _tag: "ServiceNotReadyError" } },
    ]);
    expect(await list()).toEqual({ checkpoints: [] });
    expect(await snapshots()).toEqual([]);
  }));

const abortAtPublication = (controller: AbortController, when: "before" | "at" = "at") =>
  Effect.updateService(StateStore, (store) => ({
    ...store,
    open: <A, I>(spec: StateBucketSpec<A, I>) =>
      store.open(spec).pipe(
        Effect.map(
          (bucket): StateBucket<A> => ({
            ...bucket,
            transition: (change) => {
              if (change.operation !== "publish") return bucket.transition(change);
              if (when === "before") return Effect.interrupt;
              return bucket.transition(change).pipe(Effect.tap(() => Effect.sync(() => controller.abort())));
            },
          }),
        ),
      ),
  }));

test("cancellation at publication preserves the checkpoint id and resumes every suspended container", () =>
  withApp(async ({ provide, runtimes, list }) => {
    const before = await runtimes();
    const controller = new AbortController();
    const capture = createAppCheckpoint().pipe(abortAtPublication(controller));

    const result = await Effect.runPromiseExit(provide(capture), { signal: controller.signal });

    if (!Exit.isFailure(result)) throw new Error("Capture ignored cancellation at publication.");
    expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
    expect(await runtimes()).toEqual(before);
    const id = failureOutcomeFromCause(result.cause).failureContext?.checkpointId;
    expect((await list()).checkpoints).toMatchObject([{ id }]);
  }));

test.each(["before", "at"] as const)(
  "cancellation %s recovery publication reports only a committed backup and resumes the holders",
  (when) =>
    withApp(async ({ capture, provide, runtimes, list }) => {
      const source = await capture();
      const before = await runtimes();
      const controller = new AbortController();
      const restore = restoreAppCheckpoint({ reference: source.id }).pipe(
        abortAtPublication(controller, when),
      );

      const result = await Effect.runPromiseExit(provide(restore), { signal: controller.signal });

      if (!Exit.isFailure(result)) throw new Error("Restore ignored cancellation during recovery capture.");
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(await runtimes()).toEqual(before);
      const { failureContext } = failureOutcomeFromCause(result.cause);
      expect(failureContext).toMatchObject({ checkpointId: source.id, restored: [] });
      const { checkpoints } = await list();
      if (when === "before") {
        expect(checkpoints).toMatchObject([{ id: source.id }]);
        expect(failureContext).not.toHaveProperty("recoveryCheckpointId");
      } else {
        const recovery = checkpoints.find(({ recoveryReason }) => recoveryReason === "pre-restore");
        if (recovery === undefined) throw new Error("Lost the published recovery checkpoint.");
        expect(failureContext?.recoveryCheckpointId).toBe(recovery.id);
      }
    }),
);

test("a failed restart during cancellation still identifies the published checkpoint", () =>
  withApp(async ({ provide, faults, list }) => {
    faults.resume = beta;
    const controller = new AbortController();
    const capture = createAppCheckpoint().pipe(abortAtPublication(controller));
    const result = await Effect.runPromiseExit(provide(capture), { signal: controller.signal });
    if (!Exit.isFailure(result)) throw new Error("Capture ignored a failed restart.");
    expect(Cause.hasInterrupts(result.cause)).toBe(true);
    const [saved] = (await list()).checkpoints;
    if (saved === undefined) throw new Error("Lost the published checkpoint.");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      reason: "resume-failed",
      checkpointId: saved.id,
      cause: { cause: { operation: "resume" } },
    });
  }));

test("cancelling a blocked readiness check releases the app with its saved checkpoint", () =>
  withApp(async ({ provide, runtimes, list }) => {
    const before = await runtimes();
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const capture = createAppCheckpoint().pipe(
      Effect.provideService(ServiceReadiness, {
        wait: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      }),
    );
    const fiber = Effect.runFork(provide(capture));
    try {
      await Effect.runPromise(Deferred.await(entered).pipe(Effect.timeout("3 seconds")));
      fiber.interruptUnsafe();
      const result = await Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeout("1 second")));

      if (!Exit.isFailure(result)) throw new Error("Capture ignored cancellation during readiness.");
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(await runtimes()).toEqual(before);
      const id = failureOutcomeFromCause(result.cause).failureContext?.checkpointId;
      expect((await list()).checkpoints).toMatchObject([{ id }]);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await Effect.runPromise(Fiber.interrupt(fiber));
    }
  }));
