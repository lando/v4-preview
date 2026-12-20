import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { makeLandoPaths } from "@lando/paths";
import { FileSyncStartError } from "@lando/sdk/errors";
import { AppId, type AppliedAppPlan, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect } from "effect";
import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import { beforeBatch, interruptManagedFileBatch } from "../services/interrupted-managed-file-batch.ts";
import { acceleratedPlan } from "./accelerated-start-recovery-support.ts";
import { ordinaryPlan } from "./start-file-sync-rotation-support.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

// Stop only stops an earlier name's containers, so it never prepares a retirement.
const operations = [startApp, restartApp, rebuildApp, destroyApp].map(
  (operation) => (_options: Record<string, never>, target: ResolvedAppTarget) =>
    Effect.gen(function* () {
      yield* operation({}, target);
    }),
);

const recordedOrdinary = appliedPlanRecord(ordinaryPlan);
const old: AppliedAppPlan = makeAppliedAppPlanFixture({
  ...recordedOrdinary,
  id: AppId.make("previous"),
  name: "previous",
  slug: "previous",
  identity: { appRoot: ordinaryPlan.root, ownerKey: appIdentityKey("owner", ordinaryPlan.root) },
  primaryService: ordinaryPlan.primaryService,
});

test.each(
  operations.flatMap((operation) =>
    (["engine", "provider"] as const).map((failure) => ({ operation, failure })),
  ),
)(
  "$operation validates desired accelerated $failure support before retiring an ordinary app",
  async ({ operation, failure }) => {
    const desired = {
      ...acceleratedPlan,
      // Start reconciles a rename to the data name the folder already uses.
      identity: {
        appRoot: acceleratedPlan.root,
        ownerKey: appIdentityKey("owner", acceleratedPlan.root),
        dataName: "previous",
      },
      fileSync: acceleratedPlan.fileSync.map((entry) => ({
        ...entry,
        engineId: failure === "engine" ? "unavailable" : TestFileSyncEngine.id,
      })),
    };
    let mutations = 0;
    const harness = makeHarness({
      plannedApp: desired,
      appliedPlans: [old],
      providerCanPrepareFileSync: failure !== "provider",
      onDestroy: () => mutations++,
      onApply: () => mutations++,
      onStop: () => mutations++,
    });
    try {
      const result = await Effect.runPromise(
        operation(
          {},
          { plan: desired, root: desired.root, app: { kind: "user", id: desired.id, root: desired.root } },
        ).pipe(
          Effect.provideService(
            FileSyncResolver,
            FileSyncResolver.of({
              candidates: [],
              select: () => Effect.succeed(undefined),
              acquire: (id) =>
                id === TestFileSyncEngine.id
                  ? Effect.succeed(TestFileSyncEngine)
                  : Effect.fail(
                      new FileSyncStartError({
                        engineId: id,
                        message: "Unavailable test engine",
                        remediation: "Restore the test engine.",
                      }),
                    ),
            }),
          ),
          Effect.provide(harness.layer),
          Effect.result,
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "FileSyncStartError",
          engineId: failure === "engine" ? "unavailable" : TestFileSyncEngine.id,
        },
      });
      expect(mutations).toBe(0);
      expect(harness.events).toEqual([]);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test.each(operations)(
  "%s prepares every superseded sync disposal before recovery or retirement",
  async (operation) => {
    const safe = {
      ...plan,
      id: AppId.make("safe-previous"),
      identity: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) },
    };
    const unsafe = { ...safe, id: AppId.make("unsafe-previous") };
    const calls: string[] = [];
    const harness = makeHarness({
      appliedPlans: [safe, unsafe],
      onDestroy: () => calls.push("destroy"),
      onApply: () => calls.push("apply"),
    });
    try {
      const batch = await interruptManagedFileBatch({ appRoot: plan.root, dataRoot: harness.userDataRoot });
      const base = await Effect.runPromise(harness.runtimeProviderRegistry.select());
      const result = await Effect.runPromise(
        operation({}, { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } }).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: harness.runtimeProviderRegistry,
              select: () =>
                Effect.succeed({
                  ...base,
                  inspectAppliedFileSync: (plan) =>
                    Effect.succeed({ status: plan.id === unsafe.id ? "unknown" : "ordinary" }),
                }),
            }),
          ),
          Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
          Effect.provide(harness.layer),
          Effect.result,
        ),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStopError" } });
      expect(calls).toEqual([]);
      expect(await Bun.file(batch.path).text()).toBe(beforeBatch);
      expect(await batch.pending()).toMatchObject({ state: "committing" });
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);
