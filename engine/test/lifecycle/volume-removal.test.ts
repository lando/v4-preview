import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type VolumeIdentity, type VolumeRef } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { removeExactVolumes } from "../../src/lifecycle/volume-removal.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const appId = AppId.make("app");
const ownerRoot = AbsolutePath.make("/apps/app");

const identityOf = (name: string, generation: string): VolumeIdentity => ({
  coordinationKey: JSON.stringify(["endpoint:test", name]),
  nativeName: name,
  generation,
  ownerRoot,
  origin: "created",
});

const volumeOf = (name: string, generation: string) => ({
  ref: { app: appId, store: name, scope: "app" as const } satisfies VolumeRef,
  identity: identityOf(name, generation),
});

const recordReceipt = (store: StateStoreShape, identity: VolumeIdentity) =>
  volumeInitialization(store, identity).pipe(Effect.flatMap((initialization) => initialization.recordCreation));

const readReceipt = (store: StateStoreShape, identity: VolumeIdentity) =>
  readVolumeInitialization(store, identity.coordinationKey);

test("removeExactVolumes takes the exclusive physical-volume lock and settles each removed or absent generation", async () => {
  const raw = makeTestStateStore();
  const locks: Array<{ readonly key: string; readonly mode?: string }> = [];
  const store: StateStoreShape = {
    ...raw.service,
    withLock: (key, body, options) =>
      Effect.sync(() => {
        locks.push({ key, ...(options?.mode === undefined ? {} : { mode: options.mode }) });
      }).pipe(Effect.andThen(raw.service.withLock(key, body, options))),
  };
  const removed = volumeOf("alpha", "gen-alpha");
  const absent = volumeOf("beta", "gen-beta");
  const changed = volumeOf("gamma", "gen-gamma");
  await Effect.runPromise(
    Effect.forEach([removed, absent, changed], ({ identity }) => recordReceipt(store, identity)).pipe(
      Effect.asVoid,
    ),
  );
  const outcomes: string[] = [];
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    removeVolume: (ref: VolumeRef) =>
      ref.store === "alpha"
        ? Effect.succeed({ outcome: "removed" as const })
        : ref.store === "beta"
          ? Effect.succeed({ outcome: "absent" as const })
          : Effect.succeed({ outcome: "changed" as const }),
  };

  await Effect.runPromise(
    removeExactVolumes(provider, "test-op", [removed, absent, changed], (volume, outcome) =>
      Effect.sync(() => {
        outcomes.push(`${volume.ref.store}:${outcome.outcome}`);
      }),
    ).pipe(Effect.provideService(StateStore, store)),
  );

  for (const volume of [removed, absent, changed]) {
    expect(locks).toContainEqual({
      key: physicalVolumeLockKey(volume.identity.coordinationKey),
      mode: "exclusive",
    });
  }
  expect(outcomes).toEqual(["alpha:removed", "beta:absent", "gamma:changed"]);
  expect(await Effect.runPromise(readReceipt(store, removed.identity))).toBeNull();
  expect(await Effect.runPromise(readReceipt(store, absent.identity))).toBeNull();
  expect((await Effect.runPromise(readReceipt(store, changed.identity)))?.identity.generation).toBe(
    changed.identity.generation,
  );
});
