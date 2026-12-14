import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeLandoPaths } from "@lando/paths";
import { AppId, appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startAppForTarget } from "../../src/operations/start.ts";
import {
  afterBatch,
  batchFile,
  beforeBatch,
  divergentBatch,
  interruptManagedFileBatch,
} from "../services/interrupted-managed-file-batch.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };
const previous = {
  ...plan,
  id: AppId.make("previous"),
  identity: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) },
};

for (const [name, operation] of [
  ["start", startAppForTarget],
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const) {
  test(`${name} rejects unsafe sync before transaction recovery touches app files`, async () => {
    const calls: string[] = [];
    const harness = makeHarness({
      appliedFileSyncState: "unknown",
      onDestroy: () => calls.push("destroy"),
      onApply: () => calls.push("apply"),
    });
    const batch = await interruptManagedFileBatch({ appRoot: plan.root, dataRoot: harness.userDataRoot });
    const result = await Effect.runPromise(
      operation({}, target).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
        Effect.provide(harness.layer),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: name === "start" ? "FileSyncStartError" : "FileSyncStopError" },
    });
    expect(calls).toEqual([]);
    expect(harness.events).toEqual([]);
    expect(await Bun.file(batch.path).text()).toBe(beforeBatch);
    expect(await batch.pending()).toMatchObject({ state: "committing" });
  });

  test.each([false, true])(
    `${name} refuses transaction divergence before init or provider action (rename: %s)`,
    async (rename) => {
      const calls: string[] = [];
      const harness = makeHarness({
        appliedPlans: rename ? [previous] : [],
        onApply: () => calls.push("apply"),
        onDestroy: () => calls.push("destroy"),
      });
      const batch = await interruptManagedFileBatch({
        appRoot: plan.root,
        dataRoot: harness.userDataRoot,
        diverge: true,
      });
      const result = await Effect.runPromise(
        operation({}, target).pipe(
          Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
          Effect.provide(harness.layer),
          Effect.result,
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "ManagedFileTransactionError",
          reason: "conflict",
          phase: "recover",
          conflicting: [batchFile],
        },
      });
      expect(calls).toEqual([]);
      expect(harness.events).toEqual([]);
      expect(await Bun.file(batch.path).text()).toBe(divergentBatch);
    },
  );

  test.each([false, true])(
    `${name} publishes recovered bytes before init and provider work (rename: %s)`,
    async (rename) => {
      const applied = rename ? [previous] : [];
      const calls: string[] = [];
      const expectRecovered = () => {
        // Provider callbacks are synchronous, so sample the bytes at the point of action.
        expect(readFileSync(batch.path, "utf8")).toBe(afterBatch);
      };
      const harness = makeHarness({
        appliedPlans: applied,
        onApply: () => {
          expectRecovered();
          calls.push("apply");
        },
        onDestroy: () => {
          expectRecovered();
          applied.splice(0);
          calls.push("destroy");
        },
        onPublish: (event) =>
          Effect.sync(() => {
            if (event._tag === "pre-init") {
              expectRecovered();
              calls.push("init");
            }
          }),
      });
      const batch = await interruptManagedFileBatch({ appRoot: plan.root, dataRoot: harness.userDataRoot });
      await Effect.runPromise(
        operation({}, target).pipe(
          Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
          Effect.provide(harness.layer),
        ),
      );
      expect(calls).toEqual([
        ...(rename ? ["destroy"] : []),
        "init",
        ...(name === "start" ? [] : ["destroy"]),
        "apply",
      ]);
      expect(await batch.pending()).toBeNull();
    },
  );
}
