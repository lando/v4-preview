import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, type VolumeIdentity, type VolumeInitializationRecord } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import * as StateStoreLayer from "../src/service.ts";
import { planVolumeInitializationWrite, volumeInitialization } from "../src/volume-initialization.ts";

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
