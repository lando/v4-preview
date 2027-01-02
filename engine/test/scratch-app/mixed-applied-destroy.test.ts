import { expect, test } from "bun:test";
import { Effect } from "effect";
import { runDestroy, withDestroyFixture } from "./destroy-fixture.ts";

test.each([
  ["foreign", true],
  ["unbound", false],
  ["connected", false],
] as const)(
  "explicit scratch destroy removes verified connected inventory and retires foreign records with a %s receipt",
  (mixedAppliedInventory, skipDesiredPlan) =>
    withDestroyFixture({ mixedAppliedInventory, skipDesiredPlan }, async (f) => {
      const mixed = f.mixed;
      if (mixed === undefined) throw new Error("Missing mixed scratch inventory");
      const read = () => Effect.runPromise(mixed.store.load(f.plan.root));
      expect((await read())?.groups).toHaveLength(2);

      await runDestroy(f);

      expect([...mixed.native]).toEqual([mixed.foreign.identity.fingerprint]);
      expect(await read()).toBeUndefined();
      expect(f.entries.has(f.id)).toBe(false);
      expect(f.receipt()).toBeUndefined();
      expect(f.calls.filter((call) => call === "routes" || call.startsWith("bring-down:"))).toEqual(
        mixedAppliedInventory === "connected"
          ? ["routes", "bring-down:false", "bring-down:false", "bring-down:true"]
          : ["routes"],
      );
      if (mixedAppliedInventory !== "connected") expect(f.calls).not.toContain("snapshots:list");
    }),
);

test.each(["foreign", "connected"] as const)(
  "scratch destroy preserves both groups and the %s receipt for retry after route withdrawal fails",
  (mixedAppliedInventory) =>
    withDestroyFixture({ mixedAppliedInventory, routeFail: "once" }, async (f) => {
      const mixed = f.mixed;
      if (mixed === undefined) throw new Error("Missing mixed scratch inventory");
      const read = () => Effect.runPromise(mixed.store.load(f.plan.root));
      const inventory = await read();
      const receipt = f.receipt();
      const native = [...mixed.native];

      await expect(runDestroy(f)).rejects.toMatchObject({ cause: { _tag: "ProxyError" } });
      expect(await read()).toEqual(inventory);
      expect(f.receipt()).toEqual(receipt);
      expect(f.entries.has(f.id)).toBe(true);
      expect([...mixed.native]).toEqual(native);
      expect(f.calls).not.toContain("bring-down:false");

      await runDestroy(f);
      expect([...mixed.native]).toEqual([mixed.foreign.identity.fingerprint]);
      expect(f.calls.filter((call) => call === "routes")).toHaveLength(2);
    }),
);

test.each(["unbound", "connected"] as const)(
  "scratch destroy does not reclassify the store when it changes during route withdrawal (%s receipt)",
  (mixedAppliedInventory) =>
    withDestroyFixture({ mixedAppliedInventory, replaceMixedStorageOnWithdrawal: true }, async (f) => {
      const mixed = f.mixed;
      if (mixed === undefined) throw new Error("Missing mixed scratch inventory");
      const read = () => Effect.runPromise(mixed.store.load(f.plan.root));
      const inventory = await read();
      const receipt = f.receipt();
      const native = [...mixed.native];

      await expect(runDestroy(f)).rejects.toMatchObject({ cause: { operation: "storage-identity" } });

      expect(await read()).toEqual(inventory);
      expect(f.receipt()).toEqual(receipt);
      expect(f.entries.has(f.id)).toBe(true);
      expect([...mixed.native]).toEqual(native);
    }),
);

test("scratch destroy can retry an independently owned removal after retiring the foreign receipt", () =>
  withDestroyFixture({ mixedAppliedInventory: "foreign", skipDesiredPlan: true }, async (f) => {
    const mixed = f.mixed;
    if (mixed === undefined) throw new Error("Missing mixed scratch inventory");
    const read = () => Effect.runPromise(mixed.store.load(f.plan.root));
    mixed.failNextRemoval();

    await expect(runDestroy(f)).rejects.toMatchObject({ cause: { operation: "cleanupOwnedResources" } });

    expect((await read())?.groups.map(({ engine }) => engine?.fingerprint)).toEqual([
      mixed.current.identity.fingerprint,
    ]);
    expect(f.entries.has(f.id)).toBe(true);
    expect([...mixed.native]).toHaveLength(2);

    await runDestroy(f);
    expect([...mixed.native]).toEqual([mixed.foreign.identity.fingerprint]);
    expect(await read()).toBeUndefined();
    expect(f.entries.has(f.id)).toBe(false);
  }));
