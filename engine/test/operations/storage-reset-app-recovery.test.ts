import { expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppPlan } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import {
  beginOrResumeAcceleratedStart,
  readJournal,
} from "../../src/operations/accelerated-start-journal.ts";
import { startApp } from "../../src/operations/start.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { acceleratedPlan, app, recoveryHarness } from "./accelerated-start-recovery-support.ts";
import { web } from "./start-progress-topology-support.ts";
import { resetProvider, volume, volumeMount, webStore } from "./storage-reset-app-support.ts";

test("reset finishes the matching pending start first and subsequent recovery never replays the delete", async () => {
  const provider = resetProvider();
  const services = [web.name] as const;
  const vol = volume(webStore);
  const wanted: AppPlan = makeAppPlanFixture({
    ...acceleratedPlan,
    services: Object.fromEntries(
      Object.values(acceleratedPlan.services).map((service) => [
        service.name,
        { ...service, mounts: [...service.mounts, volumeMount(webStore, "/data")] },
      ]),
    ),
    stores: [{ name: webStore, scope: "service", kind: "data" }],
    primaryService: acceleratedPlan.primaryService,
  });
  const target = { app, plan: wanted, root: wanted.root };
  const applyGenerations: (string | undefined)[] = [];
  const deletedGenerations: string[] = [];
  let phaseAtDelete: string | undefined;
  let pendingPhase = Effect.succeed<string | undefined>(undefined);
  const lostApplyReply = new ProviderUnavailableError({
    providerId: wanted.provider,
    operation: "apply",
    message: "Apply acknowledgement was lost.",
    remediation: "Check the container runtime.",
  });
  const harness = await Effect.runPromise(
    recoveryHarness({
      harnessOptions: {
        plannedApp: wanted,
        appliedPlans: [wanted],
        resolveAppliedPlan: () => Effect.succeed(wanted),
        locateVolume: provider.locateVolume,
        inspect: provider.inspect,
        providerOverrides: {
          list: provider.list,
          volumeHolders: provider.volumeHolders,
          bringDownObserved: provider.bringDownObserved,
          removeVolume: (ref, generation) =>
            Effect.gen(function* () {
              phaseAtDelete = yield* pendingPhase;
              const result = yield* provider.removeVolume(ref, generation);
              deletedGenerations.push(generation);
              return result;
            }),
        },
        apply: (plan, options) =>
          Effect.gen(function* () {
            const { identity } = yield* provider.locateVolume(vol);
            applyGenerations.push(identity?.generation);
            const result = yield* provider.apply(plan, options);
            if (applyGenerations.length === 2) return yield* lostApplyReply;
            return result;
          }),
      },
    }),
  );
  const readPending = () =>
    Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer))).then(({ pending }) => pending);
  pendingPhase = readJournal(app).pipe(
    Effect.provide(harness.layer),
    Effect.map(({ pending }) => pending?.phase),
    Effect.orDie,
  );
  // Replace the harness's whole-app attempt with one for the exact selected-start scope.
  await Effect.runPromise(
    Effect.gen(function* () {
      const whole = yield* beginOrResumeAcceleratedStart(acceleratedPlan, app);
      yield* whole.complete;
      const selected = yield* beginOrResumeAcceleratedStart(wanted, app, services);
      yield* selected.advance("record-sessions");
      yield* selected.advance("record-apply-intent");
    }).pipe(Effect.provide(harness.layer)),
  );
  const generation = () =>
    Effect.runPromise(provider.locateVolume(vol)).then(({ identity }) => identity?.generation);
  await Effect.runPromise(Effect.scoped(provider.apply(wanted, { reconcile: false })));
  const oldGeneration = await generation();
  const first = await readPending();
  expect(first?.phase).toBe("apply-intent");
  if (oldGeneration === undefined) throw new Error("expected the seeded volume to have a generation");

  const reset = await Effect.runPromiseExit(
    resetAppStorage({ services, scope: { kind: "service" } }, target).pipe(Effect.provide(harness.layer)),
  );

  if (Exit.isSuccess(reset)) throw new Error("expected the reset apply acknowledgement to be lost");
  expect(failureOutcomeFromCause(reset.cause).failureContext).toMatchObject({
    storageDeleted: [webStore],
    storageCreated: [webStore],
  });
  expect(applyGenerations).toEqual([oldGeneration, undefined]);
  expect(deletedGenerations).toEqual([oldGeneration]);
  expect(phaseAtDelete).toBe("sessions-ready");
  const interruptedReset = await readPending();
  expect(interruptedReset?.phase).toBe("apply-intent");
  expect(interruptedReset?.attemptId).not.toBe(first?.attemptId);
  const freshGeneration = await generation();
  expect(freshGeneration).toBeString();
  expect(freshGeneration).not.toBe(oldGeneration);
  const fresh = await Effect.runPromise(provider.inspect({ app: app.id, service: web.name }));

  await Effect.runPromise(startApp({ services }, target).pipe(Effect.provide(harness.layer)));

  expect(await readPending()).toBeNull();
  expect(applyGenerations).toEqual([oldGeneration, undefined, freshGeneration]);
  expect(deletedGenerations).toEqual([oldGeneration]);
  expect(await generation()).toBe(freshGeneration);
  expect(await Effect.runPromise(provider.inspect({ app: app.id, service: web.name }))).toMatchObject({
    status: "running",
    containerId: fresh.containerId,
  });
});
