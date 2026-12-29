import { expect, test } from "bun:test";
import { join } from "node:path";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { recordInterruptedPublication } from "@lando/state-store/testing";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Exit, Stream } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { client, generation, interrupted, original } from "./publication-fixture.ts";
import { tarArchive } from "./tar-fixture.ts";

const source = { _tag: "volume", ...store } as const;
const target = { ...source, store: "other" };
const archive = tarArchive([{ name: "payload", data: "contents" }]);

const helperKinds = (engine: ReturnType<typeof client>["engine"]) =>
  engine.containers.history.map(({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []).kind);

const legacySnapshot = async (f: Parameters<typeof client>[0], provider: RuntimeProviderShape) => {
  const mover = f.mover(provider);
  const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
  const info = await run(mover.resolveSnapshot(handle.id, {}));
  if (!info.native) throw new Error("Missing native snapshot");
  const { engine: _oldEngine, ...legacy } = info.native;
  await f.put({ ...info, native: legacy });
  return handle;
};

test.each(["read", "transfer", "volume copy", "copy snapshot", "native snapshot"] as const)(
  "%s cannot reconcile a bound source through a replacement engine",
  (operation) =>
    withCatalog(async (f) => {
      const { provider, read, record } = await interrupted(f);
      const foreign = client(f);
      foreign.connection.hostname = "replacement";
      foreign.engine.containers.behavior = { stdout: archive };
      const mover = f.mover({
        ...provider,
        listVolumes: operation === "native snapshot" ? foreign.plane.listVolumes : provider.listVolumes,
        exportVolume: foreign.plane.exportVolume,
        snapshotVolume: foreign.plane.snapshotVolume,
      });
      const attempt = () => {
        switch (operation) {
          case "read":
            return mover.read(source).pipe(Stream.runDrain);
          case "transfer":
            return withAppDiscovery(
              f.root,
              mover.transfer({
                from: source,
                to: { _tag: "hostPath", path: AbsolutePath.make(join(f.root, "copy.tar")) },
              }),
            ).pipe(Effect.asVoid);
          case "volume copy":
            return mover.transfer({ from: source, to: target, overwrite: true }).pipe(Effect.asVoid);
          case "copy snapshot":
          case "native snapshot":
            return mover
              .snapshot(store, {
                volumeSnapshot: operation === "copy snapshot" ? "copy" : "native",
                format: "tar",
              })
              .pipe(Effect.asVoid);
          default:
            return operation satisfies never;
        }
      };
      const result = await runScoped(attempt().pipe(Effect.result));
      expect(foreign.mutations).toEqual([]);
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
      expect(await read()).toEqual(record);
    }),
);

test("an export nested inside an import rechecks its own client before starting the helper", () =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const exporter = client(f);
    exporter.engine.containers.behavior = { stdout: archive };
    exporter.engine.observers.set("container.attach", () => {
      exporter.connection.hostname = "replacement";
    });
    const mover = f.mover({ ...provider, exportVolume: exporter.plane.exportVolume });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(mover.transfer({ from: source, to: target, overwrite: true })),
    );
    expect(exporter.connection.hostname).toBe("replacement");
    expect(exporter.mutations).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(await read()).toEqual(record);
  }));

test.each(["read", "capture", "restore"] as const)(
  "%s refuses a replacement engine before starting an adopted volume witness",
  (operation) =>
    withCatalog(async (f) => {
      const { provider, read, record, engine, connection, mutations } = await interrupted(f);
      const mover = f.mover(provider);
      const handle = operation === "restore" ? await legacySnapshot(f, provider) : undefined;
      engine.assets.volumes.set(store.store, { Name: store.store, Driver: "local" });
      engine.containers.behavior = {
        stdout: new TextEncoder().encode(
          JSON.stringify({ version: 1, ownerRoot: f.owner.appRoot, generation }),
        ),
      };
      connection.hostname = "replacement";
      const attempt = () => {
        if (handle) return mover.restore(handle, store);
        if (operation === "read") return mover.read(source).pipe(Stream.runDrain);
        return mover.snapshot(store, { volumeSnapshot: "copy" }).pipe(Effect.asVoid);
      };
      const result = await runScoped(attempt().pipe(Effect.result));
      expect(mutations).toEqual([]);
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "record-publication" } });
      expect(await read()).toEqual(record);
    }),
);

test.each(["original", "changed", "changed before commit"])(
  "legacy restore must verify the actual publisher against the predecessor: %s",
  (when) =>
    withCatalog(async (f) => {
      const { provider, read, record } = await interrupted(f);
      const publisher = client(f);
      const handle = await legacySnapshot(f, publisher.provider);
      const mover = f.mover({ ...provider, restoreVolume: publisher.plane.restoreVolume });
      if (when === "changed") publisher.connection.hostname = "replacement";
      let commits = 0;
      const result = await runScoped(
        mover
          .restore(handle, store, {
            beforeCommit: Effect.sync(() => {
              if (when === "changed before commit") publisher.connection.hostname = "replacement";
            }),
            onCommit: () => {
              commits++;
            },
          })
          .pipe(Effect.result),
      );
      expect(publisher.mutations).toEqual([]);
      expect(result._tag).toBe(when === "original" ? "Success" : "Failure");
      expect(commits).toBe(when === "original" ? 1 : 0);
      expect(await read()).toEqual(when === "original" ? null : record);
    }),
);

test("a transient failure on the native publisher after installation leaves its successor for recovery", () =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const publisher = client(f);
    const handle = await legacySnapshot(f, publisher.provider);
    const down = new ProviderUnavailableError({
      providerId: "lando",
      operation: "info",
      message: "Runtime disconnected",
      remediation: "Run `lando doctor`.",
    });
    let commits = 0;
    const result = await runScoped(
      f
        .mover({ ...provider, restoreVolume: publisher.plane.restoreVolume })
        .restore(handle, store, {
          onCommit: () => {
            commits++;
            publisher.engine.fail("engine.info", down);
          },
        })
        .pipe(Effect.result),
    );
    expect(commits).toBe(1);
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
    const pending = await read();
    expect(pending).toMatchObject({ engine: original, operation: "restore-native", snapshotId: handle.id });
    expect(pending?.transactionId).not.toBe(record?.transactionId);
    expect(helperKinds(publisher.engine)).not.toContain("dispose");
  }));

test("a native restore cannot announce a commit or borrow its locator's proof without a publisher", () =>
  withCatalog(async (f) => {
    const { provider, read, record } = await interrupted(f);
    const handle = await runScoped(f.mover(provider).snapshot(store, { volumeSnapshot: "native" }));
    let commits = 0;
    const mover = f.mover({
      ...provider,
      restoreVolume: (_, options) =>
        Effect.gen(function* () {
          options?.onCommit?.();
          yield* options?.beforeCommit ?? Effect.void;
        }),
    });
    const result = await runScoped(
      mover
        .restore(handle, store, {
          onCommit: () => {
            commits++;
          },
        })
        .pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "record-publication" } });
    expect(commits).toBe(0);
    expect(await read()).toEqual(record);
  }));

test("a bound export can feed an unbound destination without superseding its source", () =>
  withCatalog(async (f) => {
    const { provider, plane, engine, read, record } = await interrupted(f);
    const { coordinationKey } = await run(provider.locateVolume(target));
    engine.containers.behavior = { stdout: archive };
    const mover = f.mover({ ...provider, exportVolume: plane.exportVolume });
    await runScoped(mover.transfer({ from: source, to: target, overwrite: true }));
    expect(helperKinds(engine)).toContain("export");
    expect(helperKinds(engine)).toContain("publish");
    expect(await read()).toEqual(record);
    expect(await run(readVolumePublication(f.stateStore, coordinationKey))).toBeNull();
  }));

test.each(["matching", "conflicting"])("volume copy checks both %s predecessors before staging", (kind) =>
  withCatalog(async (f) => {
    const { provider, plane, engine, read, record } = await interrupted(f);
    const { coordinationKey: key } = await run(provider.locateVolume(target));
    await run(
      recordInterruptedPublication(f.stateStore, {
        key,
        nativeName: target.store,
        engine: kind === "matching" ? original : { ...original, fingerprint: "different" },
      }),
    );
    const prior = await run(readVolumePublication(f.stateStore, key));
    engine.containers.behavior = { stdout: archive };
    const mover = f.mover({ ...provider, exportVolume: plane.exportVolume });
    const result = await runScoped(
      mover.transfer({ from: target, to: source, overwrite: true }).pipe(Effect.result),
    );
    expect(result._tag).toBe(kind === "matching" ? "Success" : "Failure");
    if (kind === "matching") expect(helperKinds(engine)).toContain("publish");
    else expect(helperKinds(engine)).toEqual([]);
    expect(await read()).toEqual(kind === "matching" ? null : record);
    expect(await run(readVolumePublication(f.stateStore, key))).toEqual(prior);
  }),
);

test.each(["upgrade", "export", "import", "archive restore", "startup failure"])(
  "a stopped runtime is prepared under the volume lock before checking its fingerprint: %s",
  (operation) =>
    withCatalog(async (f) => {
      const { provider, engine, plane, record, read } = await interrupted(f);
      if (!record) throw new Error("Missing predecessor");
      const down = new ProviderUnavailableError({
        providerId: "lando",
        operation: "ensureReady",
        message: "Runtime stopped",
        remediation: "Run `lando doctor`.",
      });
      const otherKey =
        operation === "import" ? (await run(provider.locateVolume(target))).coordinationKey : undefined;
      if (otherKey)
        await run(
          recordInterruptedPublication(f.stateStore, {
            key: otherKey,
            nativeName: target.store,
            engine: original,
          }),
        );
      const handle =
        operation === "archive restore"
          ? await runScoped(f.mover(provider).snapshot(store, { volumeSnapshot: "copy", format: "tar" }))
          : undefined;
      engine.fail("volume.inspect", down);
      if (operation === "import") engine.fail("volume.inspect", down);
      engine.containers.behavior = { stdout: archive };
      let starts = 0;
      engine.observers.set("engine.info", () => {
        if (starts === 0) engine.fail("engine.info", down);
      });
      const mover = f.mover({
        ...provider,
        exportVolume: plane.exportVolume,
        ensureReady: Effect.gen(function* () {
          yield* requireExclusiveVolumeLock(record.coordinationKey).pipe(Effect.orDie);
          if (otherKey) yield* requireExclusiveVolumeLock(otherKey).pipe(Effect.orDie);
          starts++;
          if (operation === "startup failure") return yield* down;
        }),
      });
      const action = () => {
        if (handle) return mover.restore(handle, store);
        if (operation === "export") return mover.read(source).pipe(Stream.runDrain);
        if (operation === "import")
          return mover.transfer({ from: target, to: source, overwrite: true }).pipe(Effect.asVoid);
        return mover.upgradeVolume(store, () => Effect.void, { expectedGeneration: generation });
      };
      const result = await runScoped(action().pipe(Effect.result));
      if (operation === "startup failure") {
        expect(result).toMatchObject({ _tag: "Failure", failure: { cause: down } });
        expect(engine.containers.history).toHaveLength(0);
      } else expect(result._tag).toBe("Success");
      expect(starts).toBe(1);
      expect(await read()).toEqual(operation === "startup failure" || operation === "export" ? record : null);
    }),
);

test.each(["absent", "unbound"])("an %s predecessor adds no preparation or probe to an export", (prior) =>
  withCatalog(async (f) => {
    const { provider, plane, engine, connection } =
      prior === "absent" ? client(f) : await interrupted(f, false);
    const start = engine.requests.length;
    engine.fail("volume.inspect", { status: 503, body: "" });
    engine.containers.behavior = { stdout: archive };
    let starts = 0;
    const mover = f.mover({
      ...provider,
      exportVolume: plane.exportVolume,
      ensureReady: Effect.sync(() => {
        starts++;
      }),
    });
    await runScoped(mover.read(source).pipe(Stream.runDrain));
    expect(starts).toBe(0);
    expect(connection.probes).toBe(0);
    expect(
      engine.requests.slice(start).filter(({ operation }) => operation === "volume.inspect"),
    ).toHaveLength(1);
  }),
);
