import { expect, test } from "bun:test";
import { unlink, writeFile } from "node:fs/promises";
import { snapshotArchivePath, snapshotPaths } from "@lando/data-mover/snapshot-paths";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { NoProviderInstalledError, newerStateRemediation } from "@lando/sdk/errors";
import { AppId, SNAPSHOT_INFO_VERSION } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import {
  createAppCheckpoint,
  listAppCheckpoints,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, checkpointPlan, storeA, storeB } from "./checkpoint-plan-fixture.ts";

test("list reports the captured size and selection without reading the archives again", () =>
  withApp(async ({ capture, list, snapshots, paths }) => {
    const checkpoint = await capture();
    const members = await snapshots();
    const archiveBytes = members.reduce((total, snapshot) => total + snapshot.sizeBytes, 0);
    expect(checkpoint).toMatchObject({ selection: "all-eligible", archiveBytes });
    for (const snapshot of members)
      await unlink(await Effect.runPromise(snapshotArchivePath(paths, snapshot)));
    expect((await list()).checkpoints).toEqual([checkpoint]);
  }));

test("restore leaves a newer snapshot sidecar intact and surfaces its upgrade instructions", () =>
  withApp(async ({ capture, faults, paths, provide, list }) => {
    const checkpoint = await capture();
    const { sidecar } = await Effect.runPromise(snapshotPaths(paths, checkpoint.members[0].handle));
    const versions = {
      path: sidecar,
      storedVersion: SNAPSHOT_INFO_VERSION + 1,
      supportedVersion: SNAPSHOT_INFO_VERSION,
    };
    const newer = JSON.stringify({ version: versions.storedVersion, data: {} });
    await writeFile(sidecar, newer);
    faults.denySuspend = true;

    const failure = await Effect.runPromise(
      provide(restoreAppCheckpoint({ reference: checkpoint.id })).pipe(Effect.flip),
    );

    expect(taggedErrorJson(failure)).toMatchObject({
      _tag: "AppCheckpointRestoreError",
      checkpointId: checkpoint.id,
      reason: "member-integrity",
      remediation: newerStateRemediation(versions),
      cause: {
        _tag: "DataTransferError",
        cause: { _tag: "StateStoreError", reason: "newer-version", ...versions },
      },
    });
    expect(await Bun.file(sidecar).text()).toBe(newer);
    expect((await list()).checkpoints).toEqual([checkpoint]);
  }));

test("explicit selection stays explicit even when it names every eligible store", () =>
  withApp(async ({ provide, list }) => {
    const checkpoint = await Effect.runPromise(
      provide(createAppCheckpoint({ stores: [storeA, storeB], note: "before upgrade" })),
    );
    expect((await list()).checkpoints).toMatchObject([
      { id: checkpoint.id, selection: "explicit", note: "before upgrade" },
    ]);
  }));

test("the undo command targets only the saved stores from the filtered restore", () =>
  withApp(async ({ capture, provide, list }) => {
    const checkpoint = await capture();
    const result = await Effect.runPromise(
      provide(restoreAppCheckpoint({ reference: checkpoint.id, services: [alpha] })),
    );
    if (result.recovery === undefined) throw new Error("Expected a pre-restore checkpoint.");
    expect(result).toMatchObject({
      undoCommand: `lando app:checkpoint:restore ${result.recovery.id}`,
      recovery: { selection: "filtered", members: [{ store: storeA }] },
    });
    expect((await list()).checkpoints).toContainEqual(result.recovery);
    const undo = await Effect.runPromise(
      provide(restoreAppCheckpoint({ reference: result.recovery.id, noSnapshot: true })),
    );
    expect(undo.restored).toEqual([storeA]);
    expect(undo.recovery).toBeUndefined();
    expect(undo.undoCommand).toBeUndefined();
  }));

test("backing up an entire single-store checkpoint does not imply all eligible stores", () =>
  withApp(async ({ provide }) => {
    const checkpoint = await Effect.runPromise(provide(createAppCheckpoint({ services: [alpha] })));
    const result = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: checkpoint.id })));
    expect(result.recovery).toMatchObject({ selection: "checkpoint", members: [{ store: storeA }] });
  }));

test("list flags a store absent from the applied plan without selecting a live provider", () =>
  withApp(async ({ capture, provide }) => {
    const checkpoint = await capture();
    const plan = checkpointPlan(checkpoint.owner.appRoot, "volumes");
    const registry = makeTestRuntimeProviderRegistry({
      appliedPlansFor: () =>
        Effect.succeed([{ ...plan, stores: plan.stores.filter(({ name }) => name !== storeB) }]),
      select: () => Effect.die("Listing must not start a provider"),
      resolveAppliedPlan: () => Effect.die("Listing must not look for live workloads"),
    });

    const result = await Effect.runPromise(
      provide(listAppCheckpoints().pipe(Effect.provideService(RuntimeProviderRegistry, registry))),
    );
    expect(result.checkpoints).toMatchObject([
      {
        id: checkpoint.id,
        restoreIssue: { reason: "store-selection", message: expect.stringContaining(storeB) },
      },
    ]);
  }));

test.each(["app-not-applied", "applied-plan-unavailable", "ambiguous-app", "data-identity"] as const)(
  "an offline %s warning leaves the saved checkpoint intact",
  (reason) =>
    withApp(async ({ capture, provide, list }) => {
      const checkpoint = await capture();
      const plan = checkpointPlan(checkpoint.owner.appRoot, "volumes");
      const registry = makeTestRuntimeProviderRegistry({
        appliedPlansFor: () => {
          switch (reason) {
            case "app-not-applied":
              return Effect.succeed([]);
            case "applied-plan-unavailable":
              return Effect.fail(new NoProviderInstalledError({ message: "Offline" }));
            case "ambiguous-app":
              return Effect.succeed([plan, { ...plan, id: AppId.make("other") }]);
            case "data-identity":
              return Effect.succeed([{ ...plan, id: AppId.make("other") }]);
          }
        },
      });
      const result = await Effect.runPromise(
        provide(listAppCheckpoints().pipe(Effect.provideService(RuntimeProviderRegistry, registry))),
      );
      expect(result.checkpoints).toMatchObject([{ id: checkpoint.id, restoreIssue: { reason } }]);
      expect((await list()).checkpoints).toEqual([checkpoint]);
    }),
);
