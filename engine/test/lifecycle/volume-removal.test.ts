import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type VolumeIdentity, type VolumeRef } from "@lando/sdk/schema";
import { EventService, StateStore, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Stream } from "effect";
import {
  removeExactVolumes,
  settleAbsentVolume,
  settleGoneVolume,
} from "../../src/lifecycle/volume-removal.ts";
import { makeTestStateStore, recordInterruptedPublication } from "../../src/testing/state-store.ts";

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
  volumeInitialization(store, identity).pipe(
    Effect.flatMap((initialization) => initialization.recordCreation),
  );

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

const events = () => {
  const warnings: string[] = [];
  const service = EventService.of({
    publish: (event) =>
      Effect.sync(() => {
        if (event._tag === "message.warn" && "code" in event) warnings.push(String(event.code));
      }),
    subscribe: () => Stream.never,
    subscribeQueue: Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitFor: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  });
  return { service, warnings };
};

test("settleGoneVolume retires only the exact identity and warns when the store refuses", async () => {
  const raw = makeTestStateStore();
  const identity = identityOf("alpha", "gen-one");
  const replacement = identityOf("alpha", "gen-two");
  await Effect.runPromise(recordReceipt(raw.service, identity));
  const recorded = events();
  await Effect.runPromise(
    settleGoneVolume(identity).pipe(
      Effect.provideService(StateStore, raw.service),
      Effect.provideService(EventService, recorded.service),
    ),
  );
  expect(await Effect.runPromise(readReceipt(raw.service, identity))).toBeNull();
  expect(recorded.warnings).toEqual([]);

  await Effect.runPromise(recordReceipt(raw.service, replacement));
  await Effect.runPromise(
    settleGoneVolume(identity).pipe(
      Effect.provideService(StateStore, raw.service),
      Effect.provideService(EventService, recorded.service),
    ),
  );
  expect((await Effect.runPromise(readReceipt(raw.service, replacement)))?.identity.generation).toBe(
    replacement.generation,
  );
  expect(recorded.warnings).toEqual(["LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED"]);
});

test("settleAbsentVolume retires only a receipt whose name and owner root match", async () => {
  const raw = makeTestStateStore();
  const identity = identityOf("alpha", "gen-one");
  await Effect.runPromise(recordReceipt(raw.service, identity));

  await Effect.runPromise(
    settleAbsentVolume({
      coordinationKey: identity.coordinationKey,
      nativeName: "other",
      ownerRoot: ownerRoot,
    }).pipe(Effect.provideService(StateStore, raw.service)),
  );
  expect(await Effect.runPromise(readReceipt(raw.service, identity))).not.toBeNull();

  await Effect.runPromise(
    settleAbsentVolume({
      coordinationKey: identity.coordinationKey,
      nativeName: identity.nativeName,
      ownerRoot: AbsolutePath.make("/apps/other"),
    }).pipe(Effect.provideService(StateStore, raw.service)),
  );
  expect(await Effect.runPromise(readReceipt(raw.service, identity))).not.toBeNull();

  await Effect.runPromise(
    settleAbsentVolume({
      coordinationKey: identity.coordinationKey,
      nativeName: identity.nativeName,
      ownerRoot: ownerRoot,
    }).pipe(Effect.provideService(StateStore, raw.service)),
  );
  expect(await Effect.runPromise(readReceipt(raw.service, identity))).toBeNull();
});

const recordInterruptedRestore = (
  store: StateStoreShape,
  { coordinationKey, nativeName, generation }: VolumeIdentity,
) => recordInterruptedPublication(store, { key: coordinationKey, nativeName, generation });

test.each(["removed", "absent", "changed"] as const)(
  "a volume whose removal reports %s keeps an interrupted restore only when it still exists",
  async (outcome) => {
    const store = makeTestStateStore().service;
    const volume = volumeOf("alpha", "gen-one");
    await Effect.runPromise(recordInterruptedRestore(store, volume.identity));
    await Effect.runPromise(
      removeExactVolumes(
        { ...TestRuntimeProvider, id: "lando", removeVolume: () => Effect.succeed({ outcome }) },
        "test-op",
        [volume],
        () => Effect.void,
      ).pipe(Effect.provideService(StateStore, store)),
    );
    const record = await Effect.runPromise(readVolumePublication(store, volume.identity.coordinationKey));
    expect(record === null).toBe(outcome !== "changed");
  },
);

test("an absent volume with no initialization receipt still forgets its interrupted restore", async () => {
  const store = makeTestStateStore().service;
  const identity = identityOf("alpha", "gen-one");
  await Effect.runPromise(recordInterruptedRestore(store, identity));
  await Effect.runPromise(
    withPhysicalVolumeLock(
      store,
      { key: identity.coordinationKey, name: identity.nativeName, mode: "exclusive" },
      settleAbsentVolume(identity),
    ).pipe(Effect.provideService(StateStore, store)),
  );
  expect(await Effect.runPromise(readVolumePublication(store, identity.coordinationKey))).toBeNull();
});
