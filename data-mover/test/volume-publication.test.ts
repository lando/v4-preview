import { describe, expect, test } from "bun:test";
import { DataTransferError, StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import type { RuntimeProviderShape, StateStoreShape, VolumeImportSpec } from "@lando/sdk/services";
import { type VolumePublicationRecord, readVolumePublication } from "@lando/state-store/volume-publication";
import { Deferred, Effect, Exit, Fiber, type Scope, Stream } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { importedArchive, tarArchive } from "./tar-fixture.ts";

/** A present target with a known generation, at the fixture's own coordination key. */
const locatedAt = (
  coordinationKey: string,
  ownerRoot: AbsolutePath,
): RuntimeProviderShape["locateVolume"] => {
  const location = { coordinationKey, nativeName: store.store };
  return () =>
    Effect.succeed({
      ...location,
      presence: "present",
      identity: { ...location, generation: "generation-1", ownerRoot, origin: "created" },
    });
};

const makeFailingStore = (
  base: StateStoreShape,
  options: { readonly failSet?: boolean; readonly failRemove?: boolean; readonly onRemove?: () => void },
): StateStoreShape => ({
  ...base,
  open: (spec) =>
    base.open(spec).pipe(
      Effect.map((bucket) =>
        spec.namespace !== "volume-publication"
          ? bucket
          : {
              ...bucket,
              mutate: (f) =>
                bucket.mutate((current) =>
                  f(current).pipe(
                    Effect.flatMap((write) => {
                      if (options.failSet && write._tag === "Set") {
                        return Effect.fail(
                          new StateStoreError({
                            reason: "io",
                            operation: "mutate",
                            path: bucket.path,
                            remediation: "Free disk space on the state store.",
                          }),
                        );
                      }
                      if (write._tag === "Remove") options.onRemove?.();
                      if (options.failRemove && write._tag === "Remove") {
                        return Effect.fail(
                          new StateStoreError({
                            reason: "io",
                            operation: "mutate",
                            path: bucket.path,
                            remediation: "Check permissions on the state store.",
                          }),
                        );
                      }
                      return Effect.succeed(write);
                    }),
                  ),
                ),
            },
      ),
    ),
});

describe("DataMover volume publication record", () => {
  test("generic import: record is present during publish and absent after", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "new-data" }]);
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      const observed: { record: VolumePublicationRecord | null } = { record: null };
      const provider = f.provider({
        listVolumes: () => Effect.succeed([]),
        exportVolume: () => Stream.make(archive),
        importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(importedArchive(spec));
            yield* spec.beforeCommit;
            observed.record = yield* Effect.orDie(readVolumePublication(f.stateStore, key));
          }),
      });

      await runScoped(
        f.mover(provider).transfer({
          from: { _tag: "volume", app: store.app, store: "source" },
          to: { _tag: "volume", app: store.app, store: store.store },
        }),
      );

      expect(observed.record).not.toBeNull();
      expect(observed.record?.state).toBe("publishing");
      expect(observed.record?.operation).toBe("import");
      expect(observed.record?.coordinationKey).toBe(key);
      expect(observed.record?.snapshotId).toBeUndefined();
      expect(await run(readVolumePublication(f.stateStore, key))).toBeNull();
    });
  });

  test("archive restore: record is present during publish and absent after", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "snapshot-data" }]);
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      const observed: { record: VolumePublicationRecord | null } = { record: null };
      const provider = f.provider({
        locateVolume: locatedAt(key, f.owner.appRoot),
        exportVolume: () => Stream.make(archive),
        importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(importedArchive(spec));
            yield* spec.beforeCommit;
            observed.record = yield* Effect.orDie(readVolumePublication(f.stateStore, key));
          }),
      });
      const mover = f.mover(provider);
      const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "copy", format: "tar" }));

      await runScoped(mover.restore(handle, store));

      expect(observed.record).not.toBeNull();
      expect(observed.record?.state).toBe("publishing");
      expect(observed.record?.operation).toBe("restore-archive");
      expect(observed.record?.snapshotId).toBe(handle.id);
      expect(observed.record?.generation).toBe("generation-1");
      expect(observed.record?.ownerRoot).toBe(f.owner.appRoot);
      expect(await run(readVolumePublication(f.stateStore, key))).toBeNull();
    });
  });

  test("native restore: record is present during publish and absent after", async () => {
    await withCatalog(async (f) => {
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      const observed: { record: VolumePublicationRecord | null } = { record: null };
      const provider = f.provider({
        locateVolume: locatedAt(key, f.owner.appRoot),
        restoreVolume: (_spec, options) =>
          Effect.gen(function* () {
            yield* options?.beforeCommit ?? Effect.void;
            observed.record = yield* Effect.orDie(readVolumePublication(f.stateStore, key));
          }),
      });
      const mover = f.mover(provider);
      const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));

      await runScoped(mover.restore(handle, store));

      expect(observed.record).not.toBeNull();
      expect(observed.record?.state).toBe("publishing");
      expect(observed.record?.operation).toBe("restore-native");
      expect(observed.record?.snapshotId).toBe(handle.id);
      expect(observed.record?.generation).toBe("generation-1");
      expect(observed.record?.ownerRoot).toBe(f.owner.appRoot);
      expect(await run(readVolumePublication(f.stateStore, key))).toBeNull();
    });
  });

  test("absent when beforeCommit fails on all three paths", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "data" }]);
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      let published = false;
      const provider = f.provider({
        exportVolume: () => Stream.make(archive),
        importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(importedArchive(spec));
            yield* spec.beforeCommit;
            published = true;
          }),
        restoreVolume: (_spec, options) =>
          Effect.gen(function* () {
            yield* options?.beforeCommit ?? Effect.void;
            published = true;
          }),
      });
      const mover = f.mover(provider);

      // 1. Generic import with bad expectedDigest fails beforeCommit before begin.
      const importResult = await runScoped(
        mover
          .transfer({
            from: { _tag: "volume", app: store.app, store: "source" },
            to: { _tag: "volume", app: store.app, store: store.store },
            overwrite: true,
            expectedDigest: "0".repeat(64),
          })
          .pipe(Effect.result),
      );
      expect(importResult._tag).toBe("Failure");
      expect(published).toBe(false);
      expect(await run(readVolumePublication(f.stateStore, key))).toBeNull();

      // 2. Archive restore with failing caller beforeCommit.
      const copyHandle = await runScoped(mover.snapshot(store, { volumeSnapshot: "copy", format: "tar" }));
      const copyResult = await runScoped(
        mover
          .restore(copyHandle, store, {
            beforeCommit: Effect.fail("caller-refused" as const),
          })
          .pipe(Effect.result),
      );
      expect(copyResult).toMatchObject({ _tag: "Failure", failure: "caller-refused" });
      expect(published).toBe(false);
      expect(await run(readVolumePublication(f.stateStore, key))).toBeNull();

      // 3. Native restore with failing caller beforeCommit.
      const nativeHandle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
      const nativeResult = await runScoped(
        mover
          .restore(nativeHandle, store, {
            beforeCommit: Effect.fail("caller-refused" as const),
          })
          .pipe(Effect.result),
      );
      expect(nativeResult).toMatchObject({ _tag: "Failure", failure: "caller-refused" });
      expect(published).toBe(false);
      expect(await run(readVolumePublication(f.stateStore, key))).toBeNull();
    });
  });

  test("failure to write begin fails before anything destructive runs", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "data" }]);
      let destructiveRan = false;
      const provider = f.provider({
        exportVolume: () => Stream.make(archive),
        importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(importedArchive(spec));
            yield* spec.beforeCommit;
            destructiveRan = true;
          }),
      });
      const failingStore = makeFailingStore(f.stateStore, { failSet: true });
      const result = await runScoped(
        f
          .mover(provider, failingStore)
          .transfer({
            from: { _tag: "volume", app: store.app, store: "source" },
            to: { _tag: "volume", app: store.app, store: store.store },
            overwrite: true,
          })
          .pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expect(result._tag === "Failure" ? result.failure : undefined).toBeInstanceOf(DataTransferError);
      expect(destructiveRan).toBe(false);
    });
  });

  test("record survives publish failure on all three paths", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "data" }]);
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      const publishBoom = new VolumeOperationError({
        providerId: "A",
        operation: "publish",
        message: "helper crashed mid-swap",
        remediation: "Retry.",
      });
      const snapshotProvider = f.provider({ exportVolume: () => Stream.make(archive) });
      const snapshotMover = f.mover(snapshotProvider);
      const copyHandle = await runScoped(
        snapshotMover.snapshot(store, { volumeSnapshot: "copy", format: "tar" }),
      );
      const nativeHandle = await runScoped(snapshotMover.snapshot(store, { volumeSnapshot: "native" }));

      const failingProvider = f.provider({
        exportVolume: () => Stream.make(archive),
        importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(importedArchive(spec));
            yield* spec.beforeCommit;
            return yield* Effect.fail(publishBoom);
          }),
        restoreVolume: (_spec, options) =>
          Effect.gen(function* () {
            yield* options?.beforeCommit ?? Effect.void;
            return yield* Effect.fail(publishBoom);
          }),
      });
      const mover = f.mover(failingProvider);

      // 1. Generic import
      const r1 = await runScoped(
        mover
          .transfer({
            from: { _tag: "volume", app: store.app, store: "source" },
            to: { _tag: "volume", app: store.app, store: store.store },
            overwrite: true,
          })
          .pipe(Effect.result),
      );
      expect(r1._tag).toBe("Failure");
      expect((await run(readVolumePublication(f.stateStore, key)))?.operation).toBe("import");

      // 2. Archive restore (begins anew over previous publishing record)
      const r2 = await runScoped(mover.restore(copyHandle, store).pipe(Effect.result));
      expect(r2._tag).toBe("Failure");
      expect((await run(readVolumePublication(f.stateStore, key)))?.operation).toBe("restore-archive");

      // 3. Native restore
      const r3 = await runScoped(mover.restore(nativeHandle, store).pipe(Effect.result));
      expect(r3._tag).toBe("Failure");
      expect((await run(readVolumePublication(f.stateStore, key)))?.operation).toBe("restore-native");
    });
  });

  test("record survives interrupt during publish on all three paths", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "data" }]);
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      const snapshotProvider = f.provider({ exportVolume: () => Stream.make(archive) });
      const snapshotMover = f.mover(snapshotProvider);
      const copyHandle = await runScoped(
        snapshotMover.snapshot(store, { volumeSnapshot: "copy", format: "tar" }),
      );
      const nativeHandle = await runScoped(snapshotMover.snapshot(store, { volumeSnapshot: "native" }));

      const runInterrupted = async (
        expectedOp: "import" | "restore-archive" | "restore-native",
        invoke: (provider: ReturnType<typeof f.provider>) => Effect.Effect<unknown, unknown, Scope.Scope>,
      ) => {
        const entered = await run(Deferred.make<void>());
        const provider = f.provider({
          exportVolume: () => Stream.make(archive),
          importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
            Effect.gen(function* () {
              yield* Stream.runDrain(importedArchive(spec));
              yield* spec.beforeCommit;
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.never;
            }),
          restoreVolume: (_spec, options) =>
            Effect.gen(function* () {
              yield* options?.beforeCommit ?? Effect.void;
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.never;
            }),
        });
        const fiber = Effect.runFork(Effect.scoped(invoke(provider)));
        await run(Deferred.await(entered));
        await run(Fiber.interrupt(fiber));
        const exit = await run(Fiber.await(fiber));
        expect(Exit.isFailure(exit)).toBe(true);
        const record = await run(readVolumePublication(f.stateStore, key));
        expect(record?.operation).toBe(expectedOp);
      };

      await runInterrupted("import", (provider) =>
        f.mover(provider).transfer({
          from: { _tag: "volume", app: store.app, store: "source" },
          to: { _tag: "volume", app: store.app, store: store.store },
          overwrite: true,
        }),
      );
      await runInterrupted("restore-archive", (provider) => f.mover(provider).restore(copyHandle, store));
      await runInterrupted("restore-native", (provider) => f.mover(provider).restore(nativeHandle, store));
    });
  });

  test("settle failure after a good publish does not fail the restore", async () => {
    await withCatalog(async (f) => {
      const archive = tarArchive([{ name: "payload", data: "snapshot-data" }]);
      const key = (await run(f.recording.locateVolume(store))).coordinationKey;
      const provider = f.provider({
        exportVolume: () => Stream.make(archive),
        importVolume: <E, R>(spec: VolumeImportSpec<E, R>) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(importedArchive(spec));
            yield* spec.beforeCommit;
          }),
      });
      const handle = await runScoped(
        f.mover(provider).snapshot(store, { volumeSnapshot: "copy", format: "tar" }),
      );
      const failingSettleStore = makeFailingStore(f.stateStore, { failRemove: true });

      const result = await runScoped(
        f.mover(provider, failingSettleStore).restore(handle, store).pipe(Effect.result),
      );

      expect(result._tag).toBe("Success");
      expect((await run(readVolumePublication(f.stateStore, key)))?.operation).toBe("restore-archive");
    });
  });

  test.each([
    ["copy", "the provider reports it"],
    ["copy", "the provider only returns"],
    ["native", "the provider reports it"],
    ["native", "the provider only returns"],
  ] as const)(
    "a %s restore tells its caller once, while the record still exists, when %s",
    async (kind, how) => {
      await withCatalog(async (f) => {
        const key = (await run(f.recording.locateVolume(store))).coordinationKey;
        const reports = how === "the provider reports it";
        const recordPath = async () => (await run(readVolumePublication(f.stateStore, key))) !== null;
        const seen: boolean[] = [];
        let recorded = false;
        const publish = <E, R>(beforeCommit: Effect.Effect<void, E, R>, onCommit?: () => void) =>
          Effect.gen(function* () {
            yield* beforeCommit;
            recorded = yield* Effect.promise(recordPath);
            if (reports) onCommit?.();
          });
        const provider = f.provider({
          locateVolume: locatedAt(key, f.owner.appRoot),
          exportVolume: () => Stream.make(tarArchive([{ name: "payload", data: "data" }])),
          importVolume: (spec) =>
            Stream.runDrain(importedArchive(spec)).pipe(
              Effect.andThen(publish(spec.beforeCommit, spec.onCommit)),
            ),
          restoreVolume: (_spec, options) => publish(options?.beforeCommit ?? Effect.void, options?.onCommit),
        });
        const clearing = makeFailingStore(f.stateStore, {
          onRemove: () => {
            recorded = false;
          },
        });
        const handle = await runScoped(
          f.mover(provider).snapshot(store, {
            volumeSnapshot: kind,
            ...(kind === "copy" ? { format: "tar" as const } : {}),
          }),
        );
        await runScoped(
          f.mover(provider, clearing).restore(handle, store, { onCommit: () => seen.push(recorded) }),
        );
        expect(seen).toEqual([true]);
        expect(await recordPath()).toBe(false);
      });
    },
  );

  test("a restore that fails before the replacement never reports it", async () => {
    await withCatalog(async (f) => {
      const provider = f.provider({
        restoreVolume: (_spec, options) => options?.beforeCommit ?? Effect.void,
      });
      const mover = f.mover(provider);
      const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
      let committed = false;
      await runScoped(
        mover
          .restore(handle, store, {
            beforeCommit: Effect.fail("refused" as const),
            onCommit: () => {
              committed = true;
            },
          })
          .pipe(Effect.result),
      );
      expect(committed).toBe(false);
    });
  });
});
