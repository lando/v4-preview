import { expect, test } from "bun:test";
import {
  dataHelperImage,
  makeProviderDataPlane,
  volumeWitnessImage,
} from "@lando/container-runtime/data-plane";
import { seededEngine, switchableEngine } from "@lando/container-runtime/testing/seeded-engine";
import { identityRedactor } from "@lando/sdk/command-result";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Exit } from "effect";
import { runScoped, store, withCatalog } from "./catalog-fixture.ts";

const generation = "00000000-0000-4000-8000-000000000001";

const managed = (ownerRoot: string) => {
  const { engine } = seededEngine(makeExecutableAppPlanFixture(), []);
  engine.assets.volumes.set(store.store, { Name: store.store, Driver: "local" });
  engine.containers.behavior = {
    stdout: new TextEncoder().encode(JSON.stringify({ version: 1, ownerRoot, generation })),
  };
  const { change, changed, info } = switchableEngine(engine);
  const foreign: string[] = [];
  engine.observers.set("container.create", () => {
    if (changed()) foreign.push("create");
  });
  let switchOnPull = false;
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: "/managed.sock",
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    api: { ...engine.api, info },
    pullHelperImage: (ref) =>
      Effect.sync(() => {
        if (ref === volumeWitnessImage.ref) {
          if (changed()) foreign.push("acquire witness");
          if (switchOnPull) change();
          return volumeWitnessImage;
        }
        return dataHelperImage;
      }),
  });
  return {
    engine,
    provider: {
      id: "lando",
      listVolumes: plane.listVolumes,
      locateVolume: plane.locateVolume,
      snapshotVolume: plane.snapshotVolume,
      restoreVolume: plane.restoreVolume,
      removeVolumeSnapshot: plane.removeVolumeSnapshot,
    },
    foreign,
    change,
    switchOnWitness: () => {
      switchOnPull = true;
    },
  };
};

test.each([
  "initial list",
  "witness acquisition",
  "lock locator",
  "publication locator",
  "redirected publication locator",
  "redirected label-only locator",
  "final list",
  "unchanged",
])("native restore confines adopted target observations to the recording engine: %s", (when) =>
  withCatalog(async (f) => {
    const { engine, provider, foreign, change, switchOnWitness } = managed(f.owner.appRoot);
    const redirected = when.startsWith("redirected") ? managed(f.owner.appRoot) : undefined;
    redirected?.change();
    if (when === "redirected label-only locator") {
      redirected?.engine.assets.volumes.set(store.store, {
        Name: store.store,
        Labels: { "dev.lando.volume-owner": f.owner.appRoot, "dev.lando.volume-instance": "replacement" },
      });
    }
    let staged = false;
    let restoring = false;
    const mover = f.mover(
      f.provider({
        ...provider,
        locateVolume: (ref, options) => {
          if (staged && redirected) return redirected.provider.locateVolume(ref, options);
          if (restoring && when.endsWith(staged ? "publication locator" : "lock locator")) change();
          return provider.locateVolume(ref, options);
        },
      }),
    );
    const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
    restoring = true;
    engine.observers.set("container.attach", () => {
      staged = true;
    });
    if (when === "initial list") change();
    if (when === "witness acquisition") switchOnWitness();
    if (when === "final list") {
      engine.observers.set("volume.list", () => {
        if (staged) change();
      });
    }
    let committed = false;

    const result = await runScoped(
      mover
        .restore(handle, store, {
          onCommit: () => {
            committed = true;
          },
        })
        .pipe(Effect.result),
    );

    expect([...foreign, ...(redirected?.foreign ?? [])]).toEqual([]);
    expect(committed).toBe(when === "unchanged");
    expect(result).toMatchObject(
      when === "unchanged"
        ? { _tag: "Success" }
        : {
            _tag: "Failure",
            failure: { _tag: "DataTransferError", cause: { _tag: "VolumeOperationError" } },
          },
    );
  }),
);

test("an interrupted native publication keeps the bound engine after the store is replaced", () =>
  withCatalog(async (f) => {
    const { provider, change } = managed(f.owner.appRoot);
    const mover = f.mover(f.provider(provider));
    const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
    const info = await runScoped(mover.resolveSnapshot(handle.id, {}));
    if (!info.native?.engine) throw new Error("Expected a bound native capture");
    const { engine } = info.native;
    const { coordinationKey } = await runScoped(provider.locateVolume(store));

    const exit = await Effect.runPromiseExit(
      Effect.scoped(mover.restore(handle, store, { onCommit: change })),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(await runScoped(readVolumePublication(f.stateStore, coordinationKey))).toMatchObject({
      engine,
      operation: "restore-native",
      snapshotId: handle.id,
    });
  }));

test("even a matching legacy image cannot authorize an adopted target witness", () =>
  withCatalog(async (f) => {
    const { engine, provider } = managed(f.owner.appRoot);
    const mover = f.mover(f.provider(provider));
    const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
    const info = await runScoped(mover.resolveSnapshot(handle.id, {}));
    if (!info.native?.engine) throw new Error("Expected a bound native capture");
    const { engine: _recorded, ...native } = info.native;
    const legacy = { ...info, native };
    await f.put(legacy);
    const prior = engine.requests.length;

    const result = await runScoped(mover.restore(handle, store).pipe(Effect.result));

    expect(engine.requests.slice(prior)).toEqual([]);
    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "restoreVolume" } });
    expect(await runScoped(mover.resolveSnapshot(handle.id, {}))).toEqual(legacy);
  }));

test.each(["created source", "adopted source", "witness acquisition"])(
  "native capture refuses a switch while establishing source ownership: %s",
  (when) =>
    withCatalog(async (f) => {
      const { engine, provider, foreign, change, switchOnWitness } = managed(f.owner.appRoot);
      if (when === "created source") {
        engine.assets.volumes.set(store.store, {
          Name: store.store,
          Labels: { "dev.lando.volume-owner": f.owner.appRoot, "dev.lando.volume-instance": generation },
        });
      }
      engine.observers.set("volume.list", when === "witness acquisition" ? switchOnWitness : change);
      const mover = f.mover(f.provider(provider));

      const result = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }).pipe(Effect.result));

      expect(foreign).toEqual([]);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "DataTransferError", cause: { _tag: "VolumeOperationError" } },
      });
    }),
);
