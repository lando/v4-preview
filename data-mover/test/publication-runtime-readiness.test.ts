import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { recordInterruptedPublication } from "@lando/state-store/testing";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { Effect, Stream } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { archive, client, generation, interrupted, original, source, target } from "./publication-fixture.ts";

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
      if (otherKey) {
        engine.assets.volumes.set(target.store, { Name: target.store });
        await run(
          recordInterruptedPublication(f.stateStore, {
            key: otherKey,
            nativeName: target.store,
            engine: original,
          }),
        );
      }
      const handle =
        operation === "archive restore"
          ? await runScoped(f.mover(provider).snapshot(store, { volumeSnapshot: "copy", format: "tar" }))
          : undefined;
      engine.fail("volume.inspect", down);
      if (operation === "import") engine.fail("volume.inspect", down);
      engine.containers.behavior = { stdout: archive };
      let starts = 0;
      engine.observers.set("storage.identity", () => {
        if (starts === 0) engine.fail("storage.identity", down);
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
