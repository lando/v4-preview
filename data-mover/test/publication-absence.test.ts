import { expect, test } from "bun:test";
import { finishInterruptedPublication } from "@lando/container-runtime/interrupted-publication";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { databaseMigrationUnsettled, recordDatabaseMigration } from "@lando/state-store/database-migration";
import { recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Stream } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { archive, client, generation, interrupted, original, source, target } from "./publication-fixture.ts";

const transfer = { from: target, to: source, overwrite: true } as const;

test("an import cannot recreate a deleted volume until activation settles its recovery records", () =>
  withCatalog(async (f) => {
    const { engine, provider, plane, plan } = client(f);
    const { identity } = await run(provider.locateVolume(store));
    if (!identity) throw new Error("Missing volume identity");
    const { coordinationKey: key, nativeName: name } = identity;
    const { stateStore } = f;
    const lock = { key, name };
    const removed = await run(
      withPhysicalVolumeLock(
        stateStore,
        lock,
        Effect.gen(function* () {
          yield* (yield* volumeInitialization(stateStore, identity)).recordCreation;
          yield* recordDatabaseMigration(stateStore, identity);
          yield* recordInterruptedPublication(stateStore, {
            ...identity,
            key,
            engine: original,
            operation: "restore-native",
          });
          return yield* plane.removeVolume(store, identity.generation);
        }),
      ),
    );
    expect(removed.outcome).toBe("removed");
    const record = await run(readVolumePublication(stateStore, key));
    const mover = f.mover(provider);
    const result = await runScoped(mover.transfer(transfer).pipe(Effect.result));
    expect(engine.assets.volumes.has(name)).toBe(false);
    expect(engine.containers.history).toHaveLength(0);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError", remediation: expect.stringContaining("lando start") },
    });
    expect(await run(readVolumePublication(stateStore, key))).toEqual(record);
    expect(await run(databaseMigrationUnsettled(stateStore, name))).toBe(true);
    expect((await run(readVolumeInitialization(stateStore, key)))?.identity).toEqual(identity);

    const recovery = await run(
      withPhysicalVolumeLock(
        stateStore,
        lock,
        finishInterruptedPublication({ stateStore, provider, plan, ref: store, coordinationKey: key }),
      ),
    );
    expect(recovery).toEqual({ kind: "retired", because: "volume-absent" });
    expect(await run(readVolumeInitialization(stateStore, key))).toBeNull();
    expect(await run(databaseMigrationUnsettled(stateStore, name))).toBe(false);
    expect(await run(readVolumePublication(stateStore, key))).toBeNull();
    await runScoped(mover.transfer(transfer));
    expect(engine.assets.volumes.has(name)).toBe(true);
  }));

for (const role of ["locator", "importer"]) {
  const verification = role === "locator" ? "verifyPublicationEngine" : "restoreVolume";
  test.each(["absent", "unknown", "switch"])(
    `a bound target needs a verified ${role} observation: %s`,
    (when) =>
      withCatalog(async (f) => {
        const locator = await interrupted(f);
        const importer = client(f);
        const { engine, connection, mutations } = role === "locator" ? locator : importer;
        engine.observers.set("volume.inspect", ({ path }) => {
          if (!connection.probes || !path.endsWith(`/${store.store}`)) return;
          engine.observers.delete("volume.inspect");
          if (when === "switch") connection.hostname = "foreign";
          engine.fail("volume.inspect", { status: when === "unknown" ? 503 : 404, body: "" });
        });
        const mover = f.mover({ ...locator.provider, importVolume: importer.plane.importVolume });
        const result = await runScoped(mover.transfer(transfer).pipe(Effect.result));
        expect(importer.engine.containers.history).toHaveLength(0);
        expect(mutations).toEqual([]);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DataTransferError",
            cause: { operation: when === "switch" ? verification : "locateVolume" },
          },
        });
        expect(await locator.read()).toEqual(locator.record);
      }),
  );
}

test.each(["before extract", "after extract"])("an importer cannot remount a bound target lost %s", (when) =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const { engine, plane } = client(f);
    const event = when === "before extract" ? "container.list" : "container.delete";
    engine.observers.set(event, () => {
      engine.observers.delete(event);
      engine.assets.volumes.delete(store.store);
    });
    const mover = f.mover({ ...provider, importVolume: plane.importVolume });
    const result = await runScoped(mover.transfer(transfer).pipe(Effect.result));
    const helpers = engine.containers.history.map(
      ({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []).kind,
    );
    expect(helpers).toEqual(when === "before extract" ? [] : ["extract"]);
    expect(engine.assets.volumes.has(store.store)).toBe(false);
    expect(result._tag).toBe("Failure");
    expect(await read()).toEqual(record);
  }),
);

test.each(["extract", "publish", "dispose", "discard"] as const)(
  "a first native restore without a predecessor does not recreate a target lost before %s",
  (phase) =>
    withCatalog(async (f) => {
      const { engine, provider, plan } = client(f);
      const { identity } = await run(provider.locateVolume(store));
      if (!identity) throw new Error("Missing volume identity");
      const { coordinationKey: key, nativeName: name } = identity;
      const { stateStore } = f;
      const lock = { key, name };
      const mover = f.mover(provider);
      const snap = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
      await run(
        withPhysicalVolumeLock(
          stateStore,
          lock,
          Effect.gen(function* () {
            yield* (yield* volumeInitialization(stateStore, identity)).recordCreation;
            yield* recordDatabaseMigration(stateStore, identity);
          }),
        ),
      );
      expect(await run(readVolumePublication(stateStore, key))).toBeNull();
      const historyBeforeRestore = engine.containers.history.length;
      let afterBeforeCommit = false;
      if (phase === "extract") {
        engine.observers.set("container.list", () => {
          engine.observers.delete("container.list");
          engine.assets.volumes.delete(name);
        });
      }
      if (phase === "publish") {
        engine.observers.set("engine.info", () => {
          if (!afterBeforeCommit) return;
          engine.observers.delete("engine.info");
          engine.assets.volumes.delete(name);
        });
      }

      const result = await runScoped(
        mover
          .restore(snap, store, {
            beforeCommit: Effect.suspend(() => {
              afterBeforeCommit = true;
              if (phase === "discard") {
                engine.assets.volumes.delete(name);
                return Effect.fail("abort-before-commit");
              }
              return Effect.void;
            }),
            ...(phase === "dispose"
              ? {
                  onCommit: () => {
                    engine.assets.volumes.delete(name);
                  },
                }
              : {}),
          })
          .pipe(Effect.result),
      );

      const restoreHelpers = engine.containers.history
        .slice(historyBeforeRestore)
        .map(({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []).kind);
      expect(engine.assets.volumes.has(name)).toBe(false);
      expect(result._tag).toBe("Failure");
      if (phase === "extract") expect(restoreHelpers).toEqual([]);
      if (phase === "discard") expect(restoreHelpers).toEqual(["snapshot-extract"]);
      if (phase === "publish") expect(restoreHelpers).toEqual(["snapshot-extract"]);
      if (phase === "dispose") expect(restoreHelpers).toEqual(["snapshot-extract", "publish"]);

      const pending = await run(readVolumePublication(stateStore, key));
      expect(await run(databaseMigrationUnsettled(stateStore, name))).toBe(true);
      expect((await run(readVolumeInitialization(stateStore, key)))?.identity).toEqual(identity);
      if (phase === "publish" || phase === "dispose") {
        expect(pending).toMatchObject({ operation: "restore-native", generation, engine: original });
        const settled = await run(
          withPhysicalVolumeLock(
            stateStore,
            lock,
            finishInterruptedPublication({ stateStore, provider, plan, ref: store, coordinationKey: key }),
          ),
        );
        expect(settled).toEqual({ kind: "retired", because: "volume-absent" });
        expect(await run(readVolumePublication(stateStore, key))).toBeNull();
        expect(await run(databaseMigrationUnsettled(stateStore, name))).toBe(false);
        expect(await run(readVolumeInitialization(stateStore, key))).toBeNull();
      } else {
        expect(pending).toBeNull();
      }
    }),
);

test("a late missing locator cannot supersede the journal even if the importer still sees the volume", () =>
  withCatalog(async (f) => {
    const { provider, read, record, engine } = await interrupted(f);
    const importer = client(f);
    importer.engine.observers.set("container.delete", () => {
      engine.assets.volumes.delete(store.store);
    });
    const mover = f.mover({ ...provider, importVolume: importer.plane.importVolume });
    const result = await runScoped(mover.transfer(transfer).pipe(Effect.result));
    expect(result._tag).toBe("Failure");
    expect(await read()).toEqual(record);
  }));

test.each(["publish", "dispose"])(
  "loss before %s leaves the bound successor without recreating storage",
  (phase) =>
    withCatalog(async (f) => {
      const { provider, read, record } = await interrupted(f);
      const { engine, plane } = client(f);
      const remove = () => {
        engine.assets.volumes.delete(store.store);
      };
      const mover = f.mover({ ...provider, importVolume: plane.importVolume });
      const result = await runScoped(
        mover
          .upgradeVolume(store, () => Effect.void, {
            expectedGeneration: generation,
            ...(phase === "publish" ? { onCommitting: Effect.sync(remove) } : { onCommit: remove }),
          })
          .pipe(Effect.result),
      );
      expect(engine.assets.volumes.has(store.store)).toBe(false);
      expect(result._tag).toBe("Failure");
      const pending = await read();
      expect(pending).toMatchObject({ operation: "upgrade", generation, engine: original });
      expect(pending?.transactionId).not.toBe(record?.transactionId);
    }),
);

test("an upgrade loader must not create a missing bound volume for its staging mount", () =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const loader = client(f);
    loader.engine.assets.volumes.delete(store.store);
    const result = await runScoped(
      f
        .mover(provider)
        .upgradeVolume(store, loader.load, { expectedGeneration: generation })
        .pipe(Effect.result),
    );
    expect(loader.engine.assets.volumes.has(store.store)).toBe(false);
    expect(loader.engine.containers.history).toHaveLength(0);
    expect(result._tag).toBe("Failure");
    expect(await read()).toEqual(record);
  }));

test.each(["locator", "exporter"])(
  "a read cannot recreate or settle a bound source missing at the %s",
  (when) =>
    withCatalog(async (f) => {
      const current = await interrupted(f);
      const { provider, read, record } = current;
      const { engine, plane } = when === "locator" ? current : client(f);
      engine.assets.volumes.delete(store.store);
      engine.containers.behavior = { stdout: archive };
      const mover = f.mover({ ...provider, exportVolume: plane.exportVolume });
      const result = await runScoped(mover.read(source).pipe(Stream.runDrain, Effect.result));
      expect(engine.assets.volumes.has(store.store)).toBe(false);
      expect(result._tag).toBe("Failure");
      expect(await read()).toEqual(record);
    }),
);
