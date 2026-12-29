import { expect, test } from "bun:test";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { AbsolutePath } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Exit } from "effect";
import { volumeReceiptsLayer } from "../../src/lifecycle/volume-removal.ts";
import { tearDownOrphans } from "../../src/operations/orphan-teardown.ts";
import { startApp } from "../../src/operations/start.ts";
import { pruneAppStorage } from "../../src/operations/storage-prune.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { plan } from "./start-progress-topology-support.ts";
import { dbStore, desired, resetDb, target, webStore } from "./storage-reset-app-support.ts";
import { fixture } from "./volume-cleanup-support.ts";

test("an ordinary initialization write failure warns without undoing or blocking reset", async () => {
  const app = await fixture("ordinary");
  const { layer, events } = app.harness();
  const result = await Effect.runPromise(resetAppStorage(resetDb, target).pipe(Effect.provide(layer)));
  expect(result.storage.reset).toMatchObject([{ store: dbStore, previous: "removed" }]);
  expect(await app.evidence()).toMatchObject({ applied: true, present: false, receipt: app.db.identity });
  expect(events).toContainEqual(
    expect.objectContaining({ code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED" }),
  );
});

test.each(["database-migration", "volume-initialization", "volume-publication", "publication-read"] as const)(
  "reset records a confirmed delete before %s cleanup fails, and start finishes cleanup before reuse",
  async (fault) => {
    const app = await fixture(fault);
    const { layer } = app.harness();
    const exit = await Effect.runPromiseExit(resetAppStorage(resetDb, target).pipe(Effect.provide(layer)));
    if (Exit.isSuccess(exit)) throw new TypeError("Reset reused a volume before cleanup");
    const before = await app.evidence();
    const start = startApp({}, target).pipe(Effect.provide(layer));
    const retry = await Effect.runPromise(Effect.result(start));
    const after = await app.evidence();
    expect(before).toEqual({
      present: false,
      applied: false,
      publication: "publishing",
      migration: fault === "database-migration" || fault === "publication-read",
      receipt: fault === "volume-publication" ? undefined : app.db.identity,
    });
    expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
      error: {
        operation: "removeVolume",
        details: { reason: "volume-cleanup-pending", outcome: "removed" },
        cause: { _tag: "StateStoreError", reason: "io" },
      },
      failureContext: { storageDeleted: [dbStore], storageDeleteUnconfirmed: [] },
    });
    expect(retry).toMatchObject({ _tag: "Failure", failure: { operation: "finishInterruptedRestore" } });
    expect(after).toEqual(before);
    app.repair();
    await Effect.runPromise(start);
    expect(await app.evidence()).toEqual({
      present: false,
      applied: true,
      publication: undefined,
      migration: false,
      receipt: undefined,
    });
  },
);

test("an absence alone cannot tie a receipt to a restore that recorded no generation", async () => {
  const app = await fixture("unknown-generation");
  app.volumes.delete(dbStore);
  const before = await app.evidence();
  const result = await Effect.runPromise(
    Effect.result(startApp({}, target).pipe(Effect.provide(app.harness().layer))),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "finishInterruptedRestore" } });
  expect(await app.evidence()).toEqual(before);
});

test("reset doesn't record an already absent volume as a deletion or an unanswered attempt", async () => {
  const app = await fixture("database-migration");
  app.volumes.delete(dbStore);
  const exit = await Effect.runPromiseExit(
    resetAppStorage(resetDb, target).pipe(Effect.provide(app.harness().layer)),
  );
  if (Exit.isSuccess(exit)) throw new TypeError("Reset bypassed the retained journal");
  const failure = failureOutcomeFromCause(exit.cause);
  expect(failure).toMatchObject({
    error: { operation: "removeVolume", details: { reason: "volume-cleanup-pending", outcome: "absent" } },
  });
  expect(failure.failureContext?.storageDeleted).toBeUndefined();
  expect(failure.failureContext?.storageDeleteUnconfirmed).toBeUndefined();
  expect(await app.evidence()).toMatchObject({ applied: false, publication: "publishing", migration: true });
});

test.each(["other-owner", "other-generation"] as const)(
  "start cannot retire an unrelated receipt after a committed delete (%s)",
  async (fault) => {
    const app = await fixture(fault);
    const { layer } = app.harness();
    const before = await app.evidence();
    const reset = await Effect.runPromise(
      Effect.result(resetAppStorage(resetDb, target).pipe(Effect.provide(layer))),
    );
    expect(reset).toMatchObject({
      _tag: "Failure",
      failure: { details: { reason: "volume-cleanup-pending", outcome: "removed" } },
    });
    const retry = await Effect.runPromise(Effect.result(startApp({}, target).pipe(Effect.provide(layer))));
    expect(retry).toMatchObject({ _tag: "Failure", failure: { operation: "finishInterruptedRestore" } });
    expect(await app.evidence()).toEqual({ ...before, present: false });
  },
);

test("start retires only the old journal when the engine shows a replacement generation", async () => {
  const app = await fixture("other-generation");
  const { receipt } = await app.evidence();
  const current = app.volumes.get(dbStore);
  if (!current || !receipt) throw new TypeError("Expected a volume and a replacement receipt");
  app.volumes.set(dbStore, {
    ...current,
    Labels: { ...current.Labels, [VOLUME_INSTANCE_LABEL]: receipt.generation },
  });
  await Effect.runPromise(startApp({}, target).pipe(Effect.provide(app.harness().layer)));
  expect(await app.evidence()).toMatchObject({ applied: true, publication: undefined, receipt });
});

test("prune keeps a committed delete out of the unconfirmed ledger when cleanup fails", async () => {
  const app = await fixture("volume-initialization");
  const exit = await Effect.runPromiseExit(
    pruneAppStorage({}, { ...target, plan }).pipe(Effect.provide(app.harness(plan).layer)),
  );
  if (Exit.isSuccess(exit)) throw new TypeError("Prune did not report the pending cleanup");
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    error: { operation: "removeVolume", details: { reason: "volume-cleanup-pending", outcome: "removed" } },
    failureContext: { storagePruned: [dbStore], storagePruneUnconfirmed: [] },
  });
  expect(app.volumes.has(dbStore)).toBe(false);
});

test.each(["app volume", "shared cache"])(
  "owned cleanup retains the %s after DELETE until the absence settles",
  async (kind) => {
    const shared = kind === "shared cache";
    const app = await fixture("database-migration", shared);
    const ownership = makeResourceOwnershipStore(
      plan.provider,
      makePluginStateStore(app.service, AbsolutePath.make(`${plan.root}/state`), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
    );
    await Effect.runPromise(ownership.prepare({ ...desired, stores: app.stores, services: {} }));
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId: plan.provider, remediation: "Retry cleanup.", env: {} },
      endpointNamespace: "test",
      store: ownership,
      api: {
        info: app.api.info,
        request: (input) =>
          input.path.startsWith("/networks/")
            ? Effect.succeed({ status: 404, body: "" })
            : app.api.request(input),
      },
    })(plan.root, { volumes: !shared, purgeCaches: shared }).pipe(
      Effect.provideService(StateStore, app.service),
      Effect.provide(volumeReceiptsLayer),
    );
    const ownsDb = async () =>
      (await Effect.runPromise(ownership.loadOwned(plan.root)))?.resources.some(
        (entry) => entry.kind === "volume" && entry.nativeName === dbStore,
      ) ?? false;
    const result = await Effect.runPromise(Effect.result(cleanup));
    expect(app.volumes.has(dbStore)).toBe(false);
    expect(await ownsDb()).toBe(true);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { details: { reason: "volume-cleanup-pending", outcome: "removed" } },
    });
    expect(await Effect.runPromise(Effect.result(cleanup))).toMatchObject({
      _tag: "Failure",
      failure: { details: { reason: "volume-cleanup-pending", outcome: "absent" } },
    });
    expect(await ownsDb()).toBe(true);
    app.repair();
    await Effect.runPromise(cleanup);
    expect(await ownsDb()).toBe(false);
    expect(await app.evidence()).toMatchObject({
      publication: undefined,
      migration: false,
      receipt: undefined,
    });
  },
);

test.each(["removed", "absent"] as const)(
  "orphan cleanup retains earlier deletes when the last volume is %s",
  async (outcome) => {
    const app = await fixture("database-migration");
    if (outcome === "absent") app.volumes.delete(dbStore);
    const result = await Effect.runPromise(
      tearDownOrphans({
        root: plan.root,
        groups: [{ providerId: plan.provider, appId: plan.id, services: [], volumes: [app.web, app.db] }],
        options: { volumes: true, purgeCaches: false },
      }).pipe(Effect.provide(app.harness().layer), Effect.result),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        operation: "removeVolume",
        details: {
          reason: "volume-cleanup-pending",
          outcome,
          removed: outcome === "removed" ? [webStore, dbStore] : [webStore],
        },
      },
    });
    expect(app.volumes.has(webStore)).toBe(false);
    expect(app.volumes.has(dbStore)).toBe(false);
  },
);
