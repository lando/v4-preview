import { expect, test } from "bun:test";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { PortablePath } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { client, generation, interrupted, original } from "./publication-fixture.ts";

const transfer = {
  from: { _tag: "volume", app: store.app, store: "source" },
  to: { _tag: "volume", ...store },
  overwrite: true,
} as const;

test.each(["import", "restore-archive", "upgrade"] as const)(
  "%s can supersede an interrupted native restore on its original engine",
  (operation) =>
    withCatalog(async (f) => {
      const { provider, read, engine } = await interrupted(f);
      const mover = f.mover(provider);
      switch (operation) {
        case "import":
          await runScoped(mover.transfer(transfer));
          break;
        case "restore-archive": {
          const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "copy", format: "tar" }));
          await runScoped(mover.restore(handle, store));
          break;
        }
        case "upgrade":
          await runScoped(mover.upgradeVolume(store, () => Effect.void, { expectedGeneration: generation }));
          break;
        default:
          return operation satisfies never;
      }
      expect(
        engine.containers.history.map(({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []).kind),
      ).toEqual([operation === "upgrade" ? "stage" : "extract", "publish", "dispose"]);
      expect(await read()).toBeNull();
    }),
);

test.each(["foreign", "adopted volume", "missing proof", "redirected import", "switch during staging"])(
  "a bound restore survives a refused upgrade without mutations on an unverified engine: %s",
  (when) =>
    withCatalog(async (f) => {
      const { provider, read, record, connection, mutations, engine } = await interrupted(f);
      const redirected = client(f);
      redirected.connection.hostname = "foreign";
      if (when === "foreign") connection.hostname = "foreign";
      if (when === "adopted volume") {
        engine.assets.volumes.set(store.store, { Name: store.store, Driver: "local" });
        connection.hostname = "foreign";
      }
      if (when === "missing proof") connection.hostname = "";
      if (when === "switch during staging") {
        engine.observers.set("container.attach", () => {
          connection.hostname = "foreign";
        });
      }
      const mover = f.mover(
        when === "redirected import"
          ? { ...provider, importVolume: redirected.plane.importVolume }
          : provider,
      );
      let filled = false;
      const fill = () =>
        Effect.sync(() => {
          filled = true;
        });
      const result = await Effect.runPromiseExit(
        Effect.scoped(mover.upgradeVolume(store, fill, { expectedGeneration: generation })),
      );
      if (!Exit.isFailure(result)) throw new Error("Expected upgrade refusal");
      expect(failureOutcomeFromCause(result.cause).error).toMatchObject({ _tag: "DataTransferError" });
      expect(await read()).toEqual(record);
      expect([...mutations, ...redirected.mutations]).toEqual([]);
      expect(filled).toBe(false);
    }),
);

test.each(["cached locator", "unverified importer", "skipped callback"])(
  "a bound publication requires live proof from the locator and importer: %s",
  (when) =>
    withCatalog(async (f) => {
      const { provider, read, record, engine } = await interrupted(f);
      const cached = await run(provider.locateVolume(store));
      const mover = f.mover({
        ...provider,
        locateVolume: when === "cached locator" ? () => Effect.succeed(cached) : provider.locateVolume,
        importVolume:
          when === "cached locator"
            ? provider.importVolume
            : (spec) => (when === "skipped callback" ? Effect.void : spec.beforeCommit),
      });
      let committed = false;
      const result = await runScoped(
        mover
          .upgradeVolume(store, () => Effect.void, {
            expectedGeneration: generation,
            onCommit: () => {
              committed = true;
            },
          })
          .pipe(Effect.result),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "record-publication" } });
      expect(committed).toBe(false);
      expect(engine.containers.history).toHaveLength(0);
      expect(await read()).toEqual(record);
    }),
);

test.each(["original", "redirected", "switch during attach"])(
  "a separate loader client must verify the engine before mounting upgrade staging: %s",
  (when) =>
    withCatalog(async (f) => {
      const { provider, read, record } = await interrupted(f);
      const loader = client(f);
      if (when === "redirected") loader.connection.hostname = "foreign";
      if (when === "switch during attach") {
        loader.engine.observers.set("container.attach", () => {
          loader.connection.hostname = "foreign";
        });
      }
      const result = await Effect.runPromiseExit(
        Effect.scoped(
          f.mover(provider).upgradeVolume(store, loader.load, { expectedGeneration: generation }),
        ),
      );
      expect(loader.mutations).toEqual([]);
      if (when === "original") expect(Exit.isSuccess(result)).toBe(true);
      else {
        if (!Exit.isFailure(result)) throw new Error("Expected loader refusal");
        expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
          _tag: "VolumeOperationError",
          operation: "restoreVolume",
        });
      }
      if (when === "switch during attach") expect(loader.connection.hostname).toBe("foreign");
      expect(await read()).toEqual(when === "original" ? null : record);
    }),
);

test.each(["beforeCommit", "onCommitting"] as const)(
  "an importer switch at %s leaves the correct binding even when locators stay on the original client",
  (phase) =>
    withCatalog(async (f) => {
      const { provider, read, record } = await interrupted(f);
      const importer = client(f);
      const mover = f.mover({ ...provider, importVolume: importer.plane.importVolume });
      const result = await runScoped(
        mover
          .upgradeVolume(store, () => Effect.void, {
            expectedGeneration: generation,
            [phase]: Effect.sync(() => {
              importer.connection.hostname = "foreign";
            }),
          })
          .pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expect(importer.mutations).toEqual([]);
      const pending = await read();
      if (phase === "beforeCommit") expect(pending).toEqual(record);
      else {
        expect(pending).toMatchObject({ operation: "upgrade", generation, engine: original });
        expect(pending?.transactionId).not.toBe(record?.transactionId);
      }
    }),
);

test("a volume-to-volume import cannot reconcile through a redirected source helper", () =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const source = client(f);
    source.connection.hostname = "foreign";
    const mover = f.mover({ ...provider, exportVolume: source.plane.exportVolume });
    const result = await runScoped(mover.transfer(transfer).pipe(Effect.result));
    expect(result._tag).toBe("Failure");
    expect(source.mutations).toEqual([]);
    expect(await read()).toEqual(record);
  }));

test("an archive restore cannot use a target generation from a switched listing client", () =>
  withCatalog(async (f) => {
    const { provider, read, record, engine } = await interrupted(f);
    const handle = await runScoped(
      f.mover(provider).snapshot(store, { volumeSnapshot: "copy", format: "tar" }),
    );
    const listing = client(f);
    listing.engine.observers.set("volume.list", () => {
      listing.connection.hostname = "foreign";
    });
    const mover = f.mover({ ...provider, listVolumes: listing.plane.listVolumes });
    const result = await runScoped(mover.restore(handle, store).pipe(Effect.result));
    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "listVolumes" } });
    expect(engine.containers.history).toHaveLength(0);
    expect(listing.mutations).toEqual([]);
    expect(await read()).toEqual(record);
  }));

test.each(["mounted witness", "holders"])("upgrade cannot recheck %s on a redirected client", (step) =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const { engine, plane, connection, mutations } = client(f);
    engine.seedContainer("db", { Image: "fixture", HostConfig: { Binds: [`${store.store}:/data`] } });
    engine.assets.volumes.set(store.store, { Name: store.store, Driver: "local" });
    connection.hostname = "foreign";
    const beforeCommit =
      step === "holders"
        ? plane.volumeHolders(store).pipe(Effect.asVoid)
        : plane
            .observeVolume({ app: store.app, containerId: "db", destination: PortablePath.make("/data") })
            .pipe(Effect.asVoid);
    const result = await runScoped(
      f
        .mover(provider)
        .upgradeVolume(store, () => Effect.void, {
          expectedGeneration: generation,
          beforeCommit,
        })
        .pipe(Effect.result),
    );
    expect(mutations).toEqual([]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", operation: "restoreVolume" },
    });
    expect(await read()).toEqual(record);
  }),
);

test("an unbound predecessor needs no new engine identity observation", () =>
  withCatalog(async (f) => {
    const { provider, read, connection } = await interrupted(f, false);
    connection.hostname = "";
    await runScoped(
      f.mover(provider).upgradeVolume(store, () => Effect.void, { expectedGeneration: generation }),
    );
    expect(await read()).toBeNull();
    expect(connection.probes).toBe(0);
  }));
