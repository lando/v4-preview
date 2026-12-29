import { expect, spyOn, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, checkpointProvider, storeB } from "./checkpoint-plan-fixture.ts";

test("a rejected first database import resumes the suspended server", () =>
  withApp(async ({ capture, faults, provide, runtimes }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    faults.import = storeB;
    const result = await Effect.runPromiseExit(
      provide(restoreAppCheckpoint({ reference: checkpoint.id, services: [beta], noSnapshot: true })),
    );
    if (!Exit.isFailure(result)) throw new Error("Restore ignored the rejected import.");
    const failure = failureOutcomeFromCause(result.cause);
    expect(failure.error).toMatchObject({
      reason: "restore-preparation",
      cause: { _tag: "SqlRecoveryUnavailableError", service: beta },
    });
    expect(failure.failureContext?.restored).toEqual([]);
    expect(failure.failureContext?.stoppedServices).toBeUndefined();
    expect(await runtimes()).toEqual(before);
  }, "postgres"));

test.each(["publish", "dispose", "interrupt"] as const)(
  "an incomplete database restore reports only proven commits and leaves the server stopped (%s)",
  (phase) =>
    withApp(async ({ capture, list, provider, provide, runtimes }) => {
      const checkpoint = await capture();
      const before = await runtimes();
      const failure =
        phase === "interrupt"
          ? Effect.interrupt
          : Effect.fail(
              new VolumeOperationError({
                providerId: checkpointProvider,
                operation: "importVolume",
                store: storeB,
                details: { phase },
                message: "Interrupted volume replacement.",
                remediation: "Inspect the volume.",
              }),
            );
      const importVolume = provider.importVolume;
      const fault = spyOn(provider, "importVolume").mockImplementation((spec) =>
        phase === "publish"
          ? importVolume({ ...spec, beforeCommit: spec.beforeCommit.pipe(Effect.andThen(failure)) })
          : importVolume(spec).pipe(Effect.andThen(failure)),
      );
      try {
        const result = await Effect.runPromiseExit(
          provide(restoreAppCheckpoint({ reference: checkpoint.id, services: [beta] })),
        );
        if (!Exit.isFailure(result)) throw new Error("Restore ignored an incomplete publication.");
        const [recovery] = (await list()).checkpoints.filter(
          ({ recoveryReason }) => recoveryReason === "pre-restore",
        );
        if (recovery === undefined) throw new Error("The recovery checkpoint was lost.");
        const outcome = failureOutcomeFromCause(result.cause);
        if (phase === "interrupt") expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
        else expect(outcome.error).toMatchObject({ reason: "restore-incomplete" });
        expect(outcome.failureContext).toMatchObject({
          recoveryCheckpointId: recovery.id,
          restored: phase === "publish" ? [] : [storeB],
          stoppedServices: [beta],
        });
        expect(await runtimes()).toEqual(
          before.map((runtime) => (runtime.service === beta ? { ...runtime, status: "exited" } : runtime)),
        );
      } finally {
        fault.mockRestore();
      }
    }, "postgres"),
);
