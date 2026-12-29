import { expect, spyOn, test } from "bun:test";
import { snapshotArchivePath, sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { Effect } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";
import { archive, cutShort, recoverableSwap, writePayload } from "./checkpoint-publication-fixture.ts";
import { beforeDeclaration, busy, busyFile, file, savedSqliteFile } from "./checkpoint-sqlite-fixture.ts";

test.each(["manual", "pre-restore"] as const)(
  "%s capture saves only the settled bytes of the selected volume and leaves its holders stopped",
  (kind) =>
    withApp(async (app) => {
      const original = await app.capture();
      const selected = await recoverableSwap(app);
      const before = await app.runtimes();
      const other = await cutShort(app, storeB);

      const restore = restoreAppCheckpoint({ reference: original.id, services: [peer] });
      const saved =
        kind === "manual"
          ? await Effect.runPromise(app.provide(createAppCheckpoint({ stores: [storeA] })))
          : (await Effect.runPromise(app.provide(restore))).recovery;

      const snapshot = (await app.snapshots()).find(({ id }) => id === saved?.members[0].handle.id);
      if (snapshot === undefined) throw new Error("Missing saved member.");
      const path = await Effect.runPromise(snapshotArchivePath(app.paths, snapshot));
      const files = await new Bun.Archive(Bun.zstdDecompressSync(await Bun.file(path).bytes())).files();
      expect(await files.get("payload")?.text()).toBe("settled");
      expect(await selected.record()).toBeNull();
      expect(await other()).toMatchObject({ state: "publishing" });
      expect(await app.runtimes()).toEqual(before);
    }),
);

test.each(["capture", "restore", "restore without backup"] as const)(
  "%s refuses an unfinished swap before exporting or overwriting any member",
  (operation) =>
    withApp(async (app) => {
      const original = await app.capture();
      await app.stop(alpha);
      await app.stop(peer);
      await app.stop(beta);
      const before = await app.runtimes();
      const first = await writePayload(app, storeA, "new work");
      const second = await writePayload(app, storeB, "torn");
      const record = await cutShort(app, storeB);
      const pending = await record();
      app.exports.length = 0;

      const restore = { reference: original.id, noSnapshot: operation === "restore without backup" };
      const result =
        operation === "capture"
          ? await Effect.runPromise(app.provide(createAppCheckpoint()).pipe(Effect.result))
          : await Effect.runPromise(app.provide(restoreAppCheckpoint(restore)).pipe(Effect.result));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: operation === "capture" ? "checkpoint-capture" : "restore-preparation",
          cause: { _tag: "VolumeOperationError", operation: "finishInterruptedRestore", store: storeB },
        },
      });
      expect(app.exports).toEqual([]);
      expect(await first()).toBe("new work");
      expect(await second()).toBe("torn");
      expect(await record()).toEqual(pending);
      expect((await app.list()).checkpoints.map(({ id }) => id)).toEqual([original.id]);
      expect(await app.runtimes()).toEqual(before);
    }),
);

test.each(["capture", "restore", "restore without backup"] as const)(
  "%s neither queries nor suspends a running database on unsettled data",
  (operation) =>
    withApp(async (app) => {
      const original = operation === "capture" ? undefined : await app.capture();
      const before = await app.runtimes();
      const snapshots = await app.snapshots();
      const record = await cutShort(app, storeB);
      app.faults.denySuspend = true;
      app.faults.staging = { store: storeB, archive: await archive("settled") };

      const query = spyOn(app.provider, "execStream");
      try {
        const noSnapshot = operation === "restore without backup";
        const result =
          original === undefined
            ? await Effect.runPromise(app.provide(createAppCheckpoint()).pipe(Effect.result))
            : await Effect.runPromise(
                app.provide(restoreAppCheckpoint({ reference: original.id, noSnapshot })).pipe(Effect.result),
              );
        expect(query).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: original === undefined ? "checkpoint-capture" : "restore-preparation",
            cause: { operation: "finishInterruptedRestore", store: storeB, inUseBy: [beta] },
          },
        });
      } finally {
        query.mockRestore();
      }
      expect(await record()).toMatchObject({ state: "publishing" });
      expect(await app.snapshots()).toEqual(snapshots);
      expect(await app.runtimes()).toEqual(before);
    }, "postgres"),
);

test("an interrupted publication from an older generation cannot overwrite the current volume", () =>
  withApp(async (app) => {
    await app.stop(beta);
    const current = await writePayload(app, storeB, "fresh");
    const record = await cutShort(app, storeB, "retired-generation");
    app.faults.staging = { store: storeB, archive: await archive("old") };

    await Effect.runPromise(app.provide(createAppCheckpoint({ stores: [storeB] })));

    expect(await record()).toBeNull();
    expect(await current()).toBe("fresh");
  }));

test.each([
  { layout: "volumes", changed: storeB },
  { layout: "postgres", changed: storeA },
] as const)(
  "a later generation mismatch blocks settlement and database queries ($layout)",
  ({ layout, changed }) =>
    withApp(async (app) => {
      const original = await app.capture();
      const { current, record } = await recoverableSwap(app);
      const locate = app.provider.locateVolume;
      const replaced = spyOn(app.provider, "locateVolume").mockImplementation((ref, options) =>
        locate(ref, options).pipe(
          Effect.map((volume) =>
            ref.store === changed && volume.identity !== undefined
              ? { ...volume, identity: { ...volume.identity, generation: "new-generation" } }
              : volume,
          ),
        ),
      );
      const query = spyOn(app.provider, "execStream");
      try {
        const restore = restoreAppCheckpoint({ reference: original.id });
        const result = await Effect.runPromise(app.provide(restore).pipe(Effect.result));
        expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "volume-generation" } });
        expect(query).not.toHaveBeenCalled();
      } finally {
        query.mockRestore();
        replaced.mockRestore();
      }
      expect(await current()).toBe("torn");
      expect(await record()).toMatchObject({ state: "publishing" });
    }, layout),
);

const sibling = sqliteSnapshotStore("data/peer.sqlite");

test.each([
  { layout: "sqlite-siblings", store: file },
  { layout: "sqlite-siblings", store: sibling },
  { layout: "sqlite-siblings-subpath", store: sibling },
] as const)(
  "file-only capture waits for SQLite lock $store before recovering the shared backing volume ($layout)",
  ({ layout, store }) =>
    withApp(async (app) => {
      const { current, record } = await recoverableSwap(app);
      const capture = createAppCheckpoint({ stores: [file] }).pipe(busyFile(app.applied, store));
      const failure = await Effect.runPromise(app.provide(capture).pipe(Effect.flip));
      expect(failure).toMatchObject({
        reason: "checkpoint-capture",
        cause: { _tag: "SqlRecoveryUnavailableError", service: store === file ? alpha : peer, cause: busy },
      });
      expect(await current()).toBe("torn");
      expect(await record()).toMatchObject({ state: "publishing" });
      expect(await app.snapshots()).toEqual([]);
    }, layout),
);

test.each(["sqlite-on-volume", "sqlite-siblings-subpath"] as const)(
  "file-only capture settles the volume even when the SQLite helper is unavailable (%s)",
  (layout) =>
    withApp(async (app) => {
      const { current, record } = await recoverableSwap(app);
      const capture = createAppCheckpoint({ stores: [file] });
      const failure = await Effect.runPromise(app.provide(capture).pipe(Effect.flip));
      expect(failure).toMatchObject({
        reason: "checkpoint-capture",
        cause: { _tag: "SqlRecoveryUnavailableError", service: "sqlite" },
      });
      expect(await current()).toBe("settled");
      expect(await record()).toBeNull();
      expect(await app.snapshots()).toEqual([]);
    }, layout),
);

test.each([false, true])(
  "file restore takes the subpath sibling's lock only for settlement (noSnapshot: %s)",
  (noSnapshot) =>
    withApp(async (app) => {
      const saved = await Effect.runPromise(app.provide(savedSqliteFile(app.applied)));
      const { current, record } = await recoverableSwap(app);
      const restore = restoreAppCheckpoint({ reference: saved.id, noSnapshot });
      const blocked = restore.pipe(busyFile(app.applied, sibling));
      const failure = await Effect.runPromise(app.provide(blocked).pipe(Effect.flip));
      expect(failure).toMatchObject({
        reason: "restore-preparation",
        cause: { _tag: "SqlRecoveryUnavailableError", service: peer, cause: busy },
      });
      expect(await current()).toBe("torn");
      expect(await record()).toMatchObject({ state: "publishing" });

      const helperUnavailable = {
        reason: "restore-preparation",
        cause: { _tag: "SqlRecoveryUnavailableError", service: "sqlite" },
      };
      expect(await Effect.runPromise(app.provide(restore).pipe(Effect.flip))).toMatchObject(
        helperUnavailable,
      );
      expect(await current()).toBe("settled");
      expect(await record()).toBeNull();
      expect(await Effect.runPromise(app.provide(blocked).pipe(Effect.flip))).toMatchObject(
        helperUnavailable,
      );
      expect((await app.list()).checkpoints.map(({ id }) => id)).toEqual([saved.id]);
    }, "sqlite-siblings-subpath"),
);

test("an unrelated --no-snapshot restore leaves a busy SQLite volume's pending swap alone", () =>
  withApp(async (app) => {
    const saved = await Effect.runPromise(app.provide(createAppCheckpoint({ stores: [storeB] })));
    const { current, record } = await recoverableSwap(app);
    const pending = await record();
    const restore = restoreAppCheckpoint({ reference: saved.id, noSnapshot: true });
    const result = await Effect.runPromise(app.provide(restore.pipe(busyFile(app.applied, sibling))));
    expect(result.restored).toEqual([storeB]);
    expect(result.recovery).toBeUndefined();
    expect(await current()).toBe("torn");
    expect(await record()).toEqual(pending);
  }, "sqlite-siblings-subpath"));

test.each([false, true])(
  "legacy SQLite volume refusal precedes even a recoverable swap (noSnapshot: %s)",
  (noSnapshot) =>
    withApp(async (app) => {
      const original = await Effect.runPromise(app.provide(beforeDeclaration(app.applied, [storeA])));
      const { current, record } = await recoverableSwap(app);
      const pending = await record();
      const restore = restoreAppCheckpoint({ reference: original.id, noSnapshot });
      const failure = await Effect.runPromise(app.provide(restore).pipe(Effect.flip));

      expect(failure).toMatchObject({ _tag: "AppCheckpointConflictError", reason: "overlapping-stores" });
      expect(await current()).toBe("torn");
      expect(await record()).toEqual(pending);
      expect((await app.list()).checkpoints.map(({ id }) => id)).toEqual([original.id]);
    }, "sqlite-on-volume"),
);

test("a failed --no-snapshot restore leaves the earlier volume swap complete", () =>
  withApp(async (app) => {
    const original = await Effect.runPromise(app.provide(createAppCheckpoint({ stores: [storeA] })));
    const { current, record } = await recoverableSwap(app);
    app.faults.import = storeA;

    const restore = restoreAppCheckpoint({ reference: original.id, noSnapshot: true });
    const result = await Effect.runPromise(app.provide(restore).pipe(Effect.result));

    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "restore-preparation" } });
    expect(await current()).toBe("settled");
    expect(await record()).toBeNull();
    expect((await app.list()).checkpoints.map(({ id }) => id)).toEqual([original.id]);
  }));
