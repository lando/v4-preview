import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbsolutePath,
  ServiceName,
  type VolumeIdentity,
  VolumeInitializationRecord,
} from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import * as StateStoreLayer from "../src/service.ts";
import {
  planVolumeInitializationWrite,
  planVolumeRootInitializationWrite,
  readVolumeInitialization,
  volumeInitialization,
  volumeNeedsRootInitialization,
  volumeRootSettleDeferred,
} from "../src/volume-initialization.ts";
import { requireExclusiveVolumeLock, withPhysicalVolumeLock } from "../src/volume-lock.ts";

const identity: VolumeIdentity = {
  coordinationKey: "socket/data",
  nativeName: "data",
  generation: "one",
  ownerRoot: AbsolutePath.make("/owner"),
  origin: "created",
};
const isolated = async (body: (store: StateStoreShape) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-initialization-"));
  try {
    const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
    const store: StateStoreShape = {
      ...live,
      open: (spec) => live.open({ ...spec, root: { path: AbsolutePath.make(root) } }),
    };
    await body(store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("a missing record is unknown and cannot be claimed fresh", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    expect(await Effect.runPromise(state.read)).toBeNull();
    expect(await Effect.runPromise(state.begin("operation"))).toBe(false);
  }));

test("creation is idempotent and stale generation and operation claims cannot mutate refreshed state", () =>
  isolated(async (store) => {
    const first = await Effect.runPromise(volumeInitialization(store, identity));
    expect(await Effect.runPromise(first.recordCreation)).toBe(true);
    expect(await Effect.runPromise(first.begin("first"))).toBe(true);
    expect(await Effect.runPromise(first.recordCreation)).toBe(true);
    expect((await Effect.runPromise(first.read))?.state._tag).toBe("in-progress");
    const next = await Effect.runPromise(volumeInitialization(store, { ...identity, generation: "two" }));
    expect(await Effect.runPromise(next.recordCreation)).toBe(true);
    expect(await Effect.runPromise(first.finish({ operationId: "first", outcome: "seeded" }))).toBe(false);
    expect(await Effect.runPromise(first.finish({ operationId: "first", outcome: "failed" }))).toBe(false);
    expect(await Effect.runPromise(first.begin("stale"))).toBe(false);
    expect((await Effect.runPromise(next.read))?.state._tag).toBe("fresh");
    expect(await Effect.runPromise(first.recordCreation)).toBe(false);
  }));

test("adoption is unknown and never creates freshness", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, { ...identity, origin: "adopted" }));
    expect(await Effect.runPromise(state.recordCreation)).toBe(false);
    expect(await Effect.runPromise(state.read)).toBeNull();
    expect(await Effect.runPromise(state.begin("seed"))).toBe(false);
  }));

test("different owners and operation IDs cannot finish an initialization", () =>
  isolated(async (store) => {
    const owner = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(owner.recordCreation);
    await Effect.runPromise(owner.begin("winning-operation"));
    const foreign = await Effect.runPromise(
      volumeInitialization(store, { ...identity, ownerRoot: AbsolutePath.make("/foreign") }),
    );
    expect(await Effect.runPromise(foreign.recordCreation)).toBe(false);
    expect(
      await Effect.runPromise(foreign.finish({ operationId: "winning-operation", outcome: "seeded" })),
    ).toBe(false);
    expect(await Effect.runPromise(owner.finish({ operationId: "other-operation", outcome: "seeded" }))).toBe(
      false,
    );
    expect(
      await Effect.runPromise(owner.finish({ operationId: "winning-operation", outcome: "failed" })),
    ).toBe(true);
    expect((await Effect.runPromise(owner.read))?.state._tag).toBe("failed");
  }));
test("concurrent claims admit exactly one operation", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(state.recordCreation);
    const claims = await Promise.all(["a", "b", "c"].map((id) => Effect.runPromise(state.begin(id))));
    expect(claims.filter(Boolean)).toHaveLength(1);
  }));

test.each(["seeded", "failed"] as const)("finish %s requires a begun claim", (outcome) =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    expect(await Effect.runPromise(state.finish({ operationId: "seed", outcome }))).toBe(false);
    await Effect.runPromise(state.recordCreation);
    expect(await Effect.runPromise(state.finish({ operationId: "seed", outcome }))).toBe(false);
    expect((await Effect.runPromise(state.read))?.state).toEqual({ _tag: "fresh" });
  }),
);

test("empty and repeated begin claims cannot replace the winning operation", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(state.recordCreation);
    expect(await Effect.runPromise(state.begin(""))).toBe(false);
    expect(await Effect.runPromise(state.begin("winner"))).toBe(true);
    expect(await Effect.runPromise(state.begin("winner"))).toBe(false);
    expect(await Effect.runPromise(state.begin("loser"))).toBe(false);
    expect(await Effect.runPromise(state.finish({ operationId: "", outcome: "seeded" }))).toBe(false);
    expect((await Effect.runPromise(state.read))?.state).toEqual({
      _tag: "in-progress",
      operationId: "winner",
    });
  }));

test.each(["seeded", "failed"] as const)(
  "%s is terminal and creation replay preserves its outcome",
  (outcome) =>
    isolated(async (store) => {
      const state = await Effect.runPromise(volumeInitialization(store, identity));
      await Effect.runPromise(state.recordCreation);
      await Effect.runPromise(state.begin("seed"));
      expect(await Effect.runPromise(state.finish({ operationId: "seed", outcome }))).toBe(true);
      expect(await Effect.runPromise(state.recordCreation)).toBe(true);
      expect(await Effect.runPromise(state.begin("retry"))).toBe(false);
      expect(await Effect.runPromise(state.finish({ operationId: "seed", outcome: "seeded" }))).toBe(false);
      expect(await Effect.runPromise(state.finish({ operationId: "seed", outcome: "failed" }))).toBe(false);
      expect((await Effect.runPromise(state.read))?.state).toEqual({ _tag: outcome, operationId: "seed" });
    }),
);

test("creation replay is settled while fresh", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(state.recordCreation);
    expect(await Effect.runPromise(state.recordCreation)).toBe(true);
    expect((await Effect.runPromise(state.read))?.state).toEqual({ _tag: "fresh" });
  }));

test.each([
  { generation: "racing-generation", ownerRoot: identity.ownerRoot },
  { generation: identity.generation, ownerRoot: AbsolutePath.make("/racing-owner") },
])("creation refuses baseline drift: %j", (change) => {
  const baseline: VolumeInitializationRecord = { identity, state: { _tag: "fresh" } };
  const current = { ...baseline, identity: { ...identity, ...change } };
  const write = planVolumeInitializationWrite(
    current,
    { ...identity, generation: "replacement" },
    {
      operation: "record-creation",
      baseline,
    },
  );
  expect(write).toEqual({ _tag: "Keep", result: false });
});

test("retire removes the matching generation and is settled when already absent", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(state.recordCreation);
    expect(await Effect.runPromise(state.retire)).toBe(true);
    expect(await Effect.runPromise(state.read)).toBeNull();
    expect(await Effect.runPromise(state.retire)).toBe(true);
  }));

test("retiring a missing record is settled and writes nothing", () => {
  // Given no stored record for the volume
  const current = null;
  // When the record is retired
  const write = planVolumeInitializationWrite(current, identity, { operation: "retire" });
  // Then the settled operation keeps the (absent) record instead of removing a missing file
  expect(write).toEqual({ _tag: "Keep", result: true });
});

test("retire refuses a replacement generation at the same coordination key", () =>
  isolated(async (store) => {
    const original = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(original.recordCreation);
    const replacement = { ...identity, generation: "two" };
    const next = await Effect.runPromise(volumeInitialization(store, replacement));
    expect(await Effect.runPromise(next.recordCreation)).toBe(true);
    expect(await Effect.runPromise(original.retire)).toBe(false);
    expect((await Effect.runPromise(next.read))?.identity.generation).toBe("two");
  }));

test("root initialization retries interruption and failure, settles once initialized, and keeps data seeding fresh", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    expect(await Effect.runPromise(state.recordCreation)).toBe(true);
    const created = await Effect.runPromise(state.read);
    expect(created).toEqual({ identity, state: { _tag: "fresh" }, root: "pending" });
    expect(volumeNeedsRootInitialization(created, identity)).toBe(true);

    // Begin -> interrupted (stays in-progress) -> retry begin succeeds
    expect(await Effect.runPromise(state.beginRoot)).toBe(true);
    expect((await Effect.runPromise(state.read))?.root).toBe("in-progress");
    expect(await Effect.runPromise(state.beginRoot)).toBe(true);

    // Fail -> retry begin -> finish
    expect(await Effect.runPromise(state.failRoot)).toBe(true);
    expect((await Effect.runPromise(state.read))?.root).toBe("failed");
    expect(volumeNeedsRootInitialization(await Effect.runPromise(state.read), identity)).toBe(true);
    expect(await Effect.runPromise(state.beginRoot)).toBe(true);
    expect(await Effect.runPromise(state.finishRoot)).toBe(true);

    // Settled: root cannot be re-initialized, and data seeding stays fresh for db:seed
    const settled = await Effect.runPromise(state.read);
    expect(settled).toEqual({ identity, state: { _tag: "fresh" }, root: "initialized" });
    expect(volumeNeedsRootInitialization(settled, identity)).toBe(false);
    expect(await Effect.runPromise(state.beginRoot)).toBe(false);
    expect(await Effect.runPromise(state.finishRoot)).toBe(true);
    expect(await Effect.runPromise(state.begin("db-seed"))).toBe(true);
    expect(await Effect.runPromise(state.finish({ operationId: "db-seed", outcome: "seeded" }))).toBe(true);
    expect(await Effect.runPromise(state.read)).toEqual({
      identity,
      state: { _tag: "seeded", operationId: "db-seed" },
      root: "initialized",
    });
  }));

test("skipRoot settles pending, in-progress, and failed volumes without allowing later root initialization", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(state.recordCreation);
    expect(await Effect.runPromise(state.skipRoot)).toBe(true);
    expect((await Effect.runPromise(state.read))?.root).toBe("initialized");
    expect(await Effect.runPromise(state.skipRoot)).toBe(true);
    expect(await Effect.runPromise(state.beginRoot)).toBe(false);

    const failedId = {
      ...identity,
      coordinationKey: '["endpoint:unix:///run/podman.sock","lando-demo--failed-skip"]',
      nativeName: "lando-demo--failed-skip",
      generation: "gen-failed-skip",
    };
    const failedState = await Effect.runPromise(volumeInitialization(store, failedId));
    await Effect.runPromise(failedState.recordCreation);
    expect(await Effect.runPromise(failedState.beginRoot)).toBe(true);
    expect(await Effect.runPromise(failedState.failRoot)).toBe(true);
    expect(await Effect.runPromise(failedState.skipRoot)).toBe(true);
    expect((await Effect.runPromise(failedState.read))?.root).toBe("initialized");

    const inProgressId = {
      ...identity,
      coordinationKey: '["endpoint:unix:///run/podman.sock","lando-demo--inprogress-skip"]',
      nativeName: "lando-demo--inprogress-skip",
      generation: "gen-inprogress-skip",
    };
    const inProgressState = await Effect.runPromise(volumeInitialization(store, inProgressId));
    await Effect.runPromise(inProgressState.recordCreation);
    expect(await Effect.runPromise(inProgressState.beginRoot)).toBe(true);
    expect(await Effect.runPromise(inProgressState.skipRoot)).toBe(true);
    expect((await Effect.runPromise(inProgressState.read))?.root).toBe("initialized");
  }));

test.each([1, 2])("v%d receipts migrate as initialized without a pending checkpoint image", (version) =>
  isolated(async (store) => {
    const priorBucket = await Effect.runPromise(
      store.open({
        root: "userData",
        namespace: "volume-initialization",
        key: `${physicalVolumeLockKey(identity.coordinationKey)}.json`,
        schema: Schema.NullOr(VolumeInitializationRecord),
        version,
        lock: "advisory",
        onCorrupt: "fail",
      }),
    );
    const record = {
      identity,
      state: { _tag: "seeded", operationId: "ordinary seed" },
      ...(version === 2 ? { root: "initialized" as const } : {}),
    } satisfies VolumeInitializationRecord;
    await Effect.runPromise(priorBucket.set(record));

    const migrated = await Effect.runPromise(readVolumeInitialization(store, identity.coordinationKey));
    expect(migrated).toEqual(record);
    expect(volumeNeedsRootInitialization(migrated, identity)).toBe(false);
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    expect(await Effect.runPromise(state.beginRoot)).toBe(false);
    expect(planVolumeRootInitializationWrite(migrated, identity, { operation: "begin-root" })).toEqual({
      _tag: "Keep",
      result: false,
    });
  }),
);

test("a checkpoint image settles only for the exact locked generation, database service and image", () =>
  isolated(async (store) => {
    const image = { service: ServiceName.make("database"), imageId: `sha256:${"a".repeat(64)}` };
    await Effect.runPromise(
      Effect.gen(function* () {
        const receipt = yield* volumeInitialization(store, identity);
        expect(yield* receipt.recordCreation).toBe(true);
        expect(yield* receipt.begin("checkpoint", image)).toBe(true);
        expect(yield* receipt.finish({ operationId: "checkpoint", outcome: "seeded" })).toBe(true);
      }),
    );
    const reopened = await Effect.runPromise(volumeInitialization(store, identity));
    expect((await Effect.runPromise(reopened.read))?.state).toEqual({
      _tag: "seeded",
      operationId: "checkpoint",
      checkpointImage: image,
    });

    await Effect.runPromise(
      withPhysicalVolumeLock(
        store,
        { key: identity.coordinationKey, name: identity.nativeName, mode: "exclusive", resource: "database" },
        Effect.gen(function* () {
          const hold = yield* requireExclusiveVolumeLock(identity.coordinationKey);
          const stale = yield* volumeInitialization(store, { ...identity, generation: "old" });
          expect(yield* stale.settleCheckpointImage(hold, image)).toBe(false);
          expect(
            yield* reopened.settleCheckpointImage(hold, { ...image, imageId: `sha256:${"b".repeat(64)}` }),
          ).toBe(false);
          expect(
            yield* reopened.settleCheckpointImage(hold, {
              ...image,
              service: ServiceName.make("maintenance"),
            }),
          ).toBe(false);
          expect(yield* reopened.settleCheckpointImage(hold, image)).toBe(true);
        }),
      ),
    );

    expect((await Effect.runPromise(reopened.read))?.state).toEqual({
      _tag: "seeded",
      operationId: "checkpoint",
    });
  }));

test("a deferred root reads as settled, survives seeding, and only skipRoot ends it", () =>
  isolated(async (store) => {
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    await Effect.runPromise(state.recordCreation);
    expect(await Effect.runPromise(state.deferRoot)).toBe(true);
    const deferred = await Effect.runPromise(state.read);
    expect(deferred).toEqual({
      identity,
      state: { _tag: "fresh" },
      root: "initialized",
      sharedRoot: "undecided",
    });
    expect(volumeNeedsRootInitialization(deferred, identity)).toBe(false);
    expect(volumeRootSettleDeferred(deferred, identity)).toBe(true);
    expect(await Effect.runPromise(state.beginRoot)).toBe(false);
    expect(await Effect.runPromise(state.finishRoot)).toBe(false);
    expect(await Effect.runPromise(state.begin("db-seed"))).toBe(true);
    expect((await Effect.runPromise(state.read))?.sharedRoot).toBe("undecided");

    expect(await Effect.runPromise(state.skipRoot)).toBe(true);
    expect(await Effect.runPromise(state.read)).toEqual({
      identity,
      state: { _tag: "in-progress", operationId: "db-seed" },
      root: "initialized",
    });
    expect(await Effect.runPromise(state.deferRoot)).toBe(false);
  }));
