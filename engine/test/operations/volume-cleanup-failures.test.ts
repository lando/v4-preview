import { expect, test } from "bun:test";
import {
  failureOutcomeFromCause,
  mergeFailure,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { newerStateVersionError } from "@lando/state-store";
import { DATABASE_MIGRATION_VERSION } from "@lando/state-store/database-migration";
import { VOLUME_PUBLICATION_VERSION } from "@lando/state-store/volume-publication";
import { Cause, Effect, Exit } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { dbStore, queueStore, resetDb, target, webStore } from "./storage-reset-app-support.ts";
import { fixture } from "./volume-cleanup-support.ts";

const newer = newerStateVersionError({
  operation: "mutate",
  path: "/state/database-migration/db.json",
  storedVersion: DATABASE_MIGRATION_VERSION + 1,
  supportedVersion: DATABASE_MIGRATION_VERSION,
});
const close = new StateStoreError({ reason: "io", operation: "close", remediation: "Repair the mount." });
const merged = mergeFailure(Cause.fail(newer), Cause.fail(close), "cleanup");

test.each(["foreign-journal", "publication-read"] as const)(
  "an unverified absent shared cache keeps its records without blocking app removal (%s)",
  async (fault) => {
    const upgrade = newerStateVersionError({
      operation: "open",
      path: "/state/volume-publication/cache.json",
      storedVersion: VOLUME_PUBLICATION_VERSION + 1,
      supportedVersion: VOLUME_PUBLICATION_VERSION,
    });
    const app = await fixture(fault, true, fault === "publication-read" ? Cause.fail(upgrade) : undefined);
    app.volumes.delete(dbStore);
    const { cleanup, ownsDb } = await app.ownedCleanup({ volumes: true, purgeCaches: true });
    const before = await app.evidence();
    const result = await Effect.runPromise(cleanup);
    expect(result.volumesRemoved).toEqual({ data: 2, cache: 0 });
    expect(app.volumes.has(webStore)).toBe(false);
    expect(app.volumes.has(queueStore)).toBe(false);
    expect(result.skipped).toMatchObject([
      {
        kind: "volume",
        resource: dbStore,
        errorTag: "VolumeOperationError",
        remediation: expect.any(String),
      },
    ]);
    if (fault === "publication-read") {
      expect(result.skipped?.[0]?.remediation).toBe(upgrade.remediation);
      expect(result.skipped?.[0]?.reason).toContain(upgrade.remediation.replace(/\.$/u, ""));
    }
    expect(await ownsDb()).toBe(true);
    expect(await app.evidence()).toEqual(before);
  },
);

test.each(["unknown-generation", "unknown-owner"] as const)(
  "incomplete shared cache proof (%s) keeps the inventory without blocking teardown or retry",
  async (fault) => {
    const app = await fixture(fault, true);
    app.volumes.delete(dbStore);
    const { cleanup, ownsDb } = await app.ownedCleanup({ volumes: true, purgeCaches: true });
    const before = await app.evidence();
    for (const data of [2, 0]) {
      const result = await Effect.runPromise(cleanup);
      expect(result.volumesRemoved).toEqual({ data, cache: 0 });
      expect(app.volumes.size).toBe(0);
      expect(result.skipped).toMatchObject([
        { kind: "volume", resource: dbStore, reason: expect.stringMatching(/\S/u) },
      ]);
      expect(await ownsDb()).toBe(true);
      expect(await app.evidence()).toEqual(before);
    }
  },
);

test("a foreign journal on an absent app volume still blocks destructive cleanup", async () => {
  const app = await fixture("foreign-journal");
  app.volumes.delete(dbStore);
  const { cleanup, ownsDb } = await app.ownedCleanup();
  const before = await app.evidence();
  const failure = await Effect.runPromise(Effect.flip(cleanup));
  expect(failure).toMatchObject({ _tag: "VolumeOperationError", operation: "removeVolume", store: dbStore });
  expect(app.volumes.has(webStore)).toBe(true);
  expect(await ownsDb()).toBe(true);
  expect(await app.evidence()).toEqual(before);
});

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
