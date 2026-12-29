import { expect, test } from "bun:test";
import {
  failureOutcomeFromCause,
  mergeFailure,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { newerStateVersionError } from "@lando/state-store";
import { DATABASE_MIGRATION_VERSION } from "@lando/state-store/database-migration";
import { Cause, Effect, Exit } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { dbStore, resetDb, target } from "./storage-reset-app-support.ts";
import { fixture } from "./volume-cleanup-support.ts";

const newer = newerStateVersionError({
  operation: "mutate",
  path: "/state/database-migration/db.json",
  storedVersion: DATABASE_MIGRATION_VERSION + 1,
  supportedVersion: DATABASE_MIGRATION_VERSION,
});
const close = new StateStoreError({ reason: "io", operation: "close", remediation: "Repair the mount." });
const merged = mergeFailure(Cause.fail(newer), Cause.fail(close), "cleanup");

test("owned cache deletion and absent retry report both receipt failures and retain ownership", async () => {
  const app = await fixture("database-migration", true, merged);
  const { cleanup, ownsDb } = await app.ownedCleanup();
  for (const outcome of ["removed", "absent"]) {
    const exit = await Effect.runPromiseExit(cleanup);
    if (Exit.isSuccess(exit)) throw new TypeError("Cleanup bypassed the retained journal");
    expect(await ownsDb()).toBe(true);
    expect(await app.evidence()).toMatchObject({
      present: false,
      publication: "publishing",
      migration: true,
    });
    expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
      error: {
        operation: "removeVolume",
        cause: newer,
        remediation: expect.stringContaining(newer.remediation),
        details: { reason: "volume-cleanup-pending", outcome },
      },
      additionalErrors: [
        {
          role: "cleanup",
          error: { _tag: "VolumeOperationError", cause: close, remediation: close.remediation },
        },
      ],
    });
  }
});

test("reset and subsequent start preserve each settlement failure's repair advice", async () => {
  const app = await fixture("database-migration", false, merged);
  const { layer } = app.harness();
  for (const [operation, action] of [
    ["removeVolume", resetAppStorage(resetDb, target)],
    ["finishInterruptedRestore", startApp({}, target)],
  ] as const) {
    const exit = await Effect.runPromiseExit(action.pipe(Effect.provide(layer)));
    if (Exit.isSuccess(exit)) throw new TypeError("The app reused an unsettled volume");
    const failure = failureOutcomeFromCause(exit.cause);
    expect(await app.evidence()).toMatchObject({ present: false, applied: false, publication: "publishing" });
    expect(failure.error).toMatchObject({
      operation,
      cause: newer,
      remediation: expect.stringContaining(newer.remediation),
    });
    if (operation === "removeVolume") {
      expect(failure.failureContext).toMatchObject({
        storageDeleted: [dbStore],
        storageDeleteUnconfirmed: [],
      });
      expect(failure.error).toMatchObject({
        remediation: expect.stringContaining(storageResetStartRemediation),
      });
    }
    expect(failure.additionalErrors).toMatchObject([
      {
        role: "cleanup",
        error: { _tag: "VolumeOperationError", cause: close, remediation: close.remediation },
      },
    ]);
  }
});

test("reset and recovery keep the primary alongside a cleanup defect and interruption", async () => {
  const defect = new TypeError("Store close crashed");
  const cause = mergeFailure(
    mergeFailure(Cause.fail(newer), Cause.die(defect), "cleanup"),
    Cause.interrupt(42),
    "peer",
  );
  const app = await fixture("database-migration", false, cause);
  const { layer } = app.harness();
  for (const action of [resetAppStorage(resetDb, target), startApp({}, target)]) {
    const exit = await Effect.runPromiseExit(action.pipe(Effect.provide(layer)));
    if (Exit.isSuccess(exit)) throw new TypeError("The app ignored the settlement failure");
    expect(Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
      kind: "typed",
      error: { _tag: "VolumeOperationError", cause: newer },
      additionalErrors: [{ role: "cleanup", error: defect }],
    });
  }
});
