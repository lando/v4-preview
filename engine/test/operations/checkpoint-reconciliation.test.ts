import { expect, spyOn, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ProviderUnavailableError, ProxyApplyError } from "@lando/sdk/errors";
import { RouterService } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";

test.each(["before", "after"] as const)(
  "checkpoint failure %s publication withdraws only the route of the holder that failed to resume",
  (when) =>
    withApp(async ({ faults, provide, routes, runtimes, list }) => {
      const before = await runtimes();
      faults.resume = alpha;
      if (when === "before") faults.export = storeB;

      const result = await Effect.runPromiseExit(provide(createAppCheckpoint()));

      if (!Exit.isFailure(result)) throw new Error("A failed restart went unreported.");
      const failure = failureOutcomeFromCause(result.cause);
      const { checkpoints } = await list();
      if (when === "before") {
        expect(checkpoints).toEqual([]);
        expect(failure.error).toMatchObject({ reason: "checkpoint-capture" });
        expect(failure.additionalErrors).toMatchObject([
          { role: "cleanup", error: { cause: { operation: "resume" } } },
        ]);
      } else {
        expect(checkpoints).toHaveLength(1);
        expect(failure.error).toMatchObject({ reason: "resume-failed", checkpointId: checkpoints[0]?.id });
        expect(failure.additionalErrors).toEqual([]);
      }
      expect(await runtimes()).toEqual(
        before.map((runtime) => (runtime.service === alpha ? { ...runtime, status: "exited" } : runtime)),
      );
      expect((await routes()).map(({ service }) => service)).toEqual([beta]);
    }),
);

test("route cleanup failure preserves the saved checkpoint and the failed restart", () =>
  withApp(async ({ applied, faults, provide, list }) => {
    faults.resume = alpha;
    const routerFailure = new ProxyApplyError({
      app: applied.id,
      proxyId: "test",
      message: "Route publication failed.",
      remediation: "Check the router.",
    });
    const capture = createAppCheckpoint().pipe(
      Effect.updateService(RouterService, (router) => ({
        ...router,
        applyRoutes: () => Effect.fail(routerFailure),
      })),
    );

    const result = await Effect.runPromiseExit(provide(capture));

    if (!Exit.isFailure(result)) throw new Error("A failed restart went unreported.");
    const [saved] = (await list()).checkpoints;
    if (saved === undefined) throw new Error("Lost the published checkpoint.");
    expect(failureOutcomeFromCause(result.cause)).toMatchObject({
      error: { reason: "resume-failed", checkpointId: saved.id, cause: { cause: { operation: "resume" } } },
      failureContext: { checkpointId: saved.id },
      additionalErrors: [{ role: "cleanup", error: { _tag: "ProxyApplyError" } }],
    });
  }));

test("failed inventory during cleanup keeps the proven stopped holders and the partial restore receipt", () =>
  withApp(async ({ capture, faults, provider, provide, routes }) => {
    const saved = await capture();
    const published = await routes();
    faults.import = storeB;
    const inventory = spyOn(provider, "list").mockImplementation(() =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: provider.id,
          operation: "list",
          message: "Inventory failed.",
          remediation: "Check the provider.",
        }),
      ),
    );
    try {
      const result = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: saved.id })));
      if (!Exit.isFailure(result)) throw new Error("Restore ignored the rejected import.");
      expect(failureOutcomeFromCause(result.cause)).toMatchObject({
        error: { reason: "restore-incomplete", checkpointId: saved.id },
        failureContext: { restored: [storeA], stoppedServices: [alpha, peer, beta] },
        additionalErrors: [{ role: "cleanup", error: { cause: { operation: "list" } } }],
      });
      expect(await routes()).toEqual(published);
    } finally {
      inventory.mockRestore();
    }
  }));

test("a container that vanished during inventory is not reported as stopped with its siblings", () =>
  withApp(async ({ capture, faults, provider, provide, routes, stop }) => {
    const saved = await capture();
    faults.import = storeB;
    const list = provider.list;
    const inventory = spyOn(provider, "list").mockImplementation((filter) =>
      list(filter).pipe(
        Effect.tap(() => Effect.promise(() => stop(alpha, "remove"))),
        Effect.map((rows) =>
          rows.map((row) =>
            row.service === alpha ? { ...row, publications: { status: "missing" as const } } : row,
          ),
        ),
      ),
    );
    try {
      const result = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: saved.id })));
      if (!Exit.isFailure(result)) throw new Error("Restore ignored the rejected import.");
      expect(failureOutcomeFromCause(result.cause)).toMatchObject({
        error: { reason: "restore-incomplete", checkpointId: saved.id },
        failureContext: { restored: [storeA], stoppedServices: [peer, beta] },
        additionalErrors: [{ role: "cleanup", error: { cause: { reason: "holder-not-quiet" } } }],
      });
      expect(await routes()).toEqual([]);
    } finally {
      inventory.mockRestore();
    }
  }));

test.each(["import", "list"] as const)(
  "partial restore reconciles stopped siblings without stopping a replacement during %s",
  (phase) =>
    withApp(async ({ applied, capture, faults, list, provider, provide, routes, runtimes, stop }) => {
      const saved = await capture();
      const before = await runtimes();
      faults.import = storeB;
      const service = applied.services[alpha];
      if (service === undefined) throw new Error("Missing routed service.");
      const replacement = makeAppPlanFixture({ ...applied, services: { [alpha]: service } });
      const replace = Effect.promise(async () => {
        await stop(alpha, "remove");
        await Effect.runPromise(Effect.scoped(provider.apply(replacement, { reconcile: false })));
      });
      const importVolume = provider.importVolume;
      const inventory = provider.list;
      let failed = false;
      const write = spyOn(provider, "importVolume").mockImplementation((spec) => {
        if (spec.target.store !== storeB) return importVolume(spec);
        failed = true;
        return (phase === "import" ? replace : Effect.void).pipe(Effect.andThen(importVolume(spec)));
      });
      const observe = spyOn(provider, "list").mockImplementation((filter) =>
        (failed && phase === "list" ? replace : Effect.void).pipe(Effect.andThen(inventory(filter))),
      );
      const secondStop = spyOn(provider, "bringDownObserved");
      try {
        const result = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: saved.id })));

        if (!Exit.isFailure(result)) throw new Error("Restore ignored the rejected import.");
        const recovery = (await list()).checkpoints.find(
          ({ recoveryReason }) => recoveryReason === "pre-restore",
        );
        if (recovery === undefined) throw new Error("Lost the recovery checkpoint.");
        const failure = failureOutcomeFromCause(result.cause);
        expect(failure.error).toMatchObject({
          reason: "restore-incomplete",
          checkpointId: saved.id,
          recoveryCheckpointId: recovery.id,
        });
        expect(failure.failureContext?.restored).toEqual([storeA]);
        expect(failure.failureContext?.stoppedServices).toEqual([peer, beta]);
        expect(secondStop).not.toHaveBeenCalled();
        const current = await runtimes();
        expect(current.find(({ service }) => service === alpha)?.containerId).not.toBe(
          before.find(({ service }) => service === alpha)?.containerId,
        );
        expect(current.filter(({ status }) => status === "running").map(({ service }) => service)).toEqual([
          alpha,
        ]);
        expect((await routes()).map(({ service }) => service)).toEqual([alpha]);
        expect(failure.additionalErrors).toMatchObject([
          { role: "cleanup", error: { cause: { reason: "holder-not-quiet" } } },
        ]);
      } finally {
        secondStop.mockRestore();
        observe.mockRestore();
        write.mockRestore();
      }
    }),
);
