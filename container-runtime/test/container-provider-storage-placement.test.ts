import { expect, test } from "bun:test";
import { appliedPlanRecord } from "@lando/sdk/schema";
import { Effect } from "effect";
import { networkOwnershipLabels } from "../src/native-ownership.ts";
import { withTeardownStorage } from "../src/provider-assembly.ts";
import {
  endpoint,
  firstUuid,
  fixture,
  markerName,
  otherUuid,
  plan,
  providerId,
} from "./support/container-provider-storage-placement-fixture.ts";

test("#4426 cached provider cannot tear down or forget a plan after the storage at its socket changes", async () => {
  const native = fixture(firstUuid);
  const { operations, planState } = native.assemble();
  const original = await Effect.runPromise(native.podmanStorage.read());
  if (original === undefined) throw new Error("Fixture has no storage marker.");
  const applied = { ...appliedPlanRecord(plan), engineIdentity: original };
  native.seedPlan(applied);
  native.switchStore();

  const result = await Effect.runPromise(
    Effect.result(operations.bringDown({ app: plan.id }, { containers: "remove", volumes: false })),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
  expect(native.writes).toEqual([]);
  expect(await Effect.runPromise(planState.appliedPlans.resolvePlan(plan.id))).toBe(applied);
});

test("#4426 fresh apply persists the readback winner in both the plan and ownership inventory", async () => {
  const native = fixture(undefined);
  const { operations, planState } = native.assemble();

  await Effect.runPromise(operations.apply(plan, { reconcile: false }));

  const original = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
  expect(original).toBeDefined();
  expect((await Effect.runPromise(planState.appliedPlans.resolvePlan(plan.id)))?.engineIdentity).toEqual(
    original,
  );
  const inventory = await Effect.runPromise(native.inventoryFor().load(plan.root));
  expect(inventory?.groups.map(({ engine }) => engine)).toEqual([original]);
  expect(native.writes).toEqual(["/volumes/create"]);
});

test.each([
  "unbound plan",
  "legacy plan",
  "missing marker with bound plan",
  "unbound inventory",
  "foreign inventory",
] as const)("#4426 apply never creates a marker for an existing %s", async (holding) => {
  const native = fixture(undefined);
  const { operations, planState } = native.assemble();
  const legacy = { fingerprint: "a".repeat(64), endpoint };
  const original = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
  if (original === undefined) throw new Error("Fixture has no storage marker.");
  const record = appliedPlanRecord(plan);
  switch (holding) {
    case "unbound plan":
      native.seedPlan(record);
      break;
    case "legacy plan":
      native.seedPlan({ ...record, engineIdentity: legacy });
      break;
    case "missing marker with bound plan":
      native.seedPlan({ ...record, engineIdentity: original });
      break;
    case "unbound inventory":
      await Effect.runPromise(native.inventoryFor().prepare(plan));
      break;
    case "foreign inventory":
      await Effect.runPromise(native.inventoryFor(original).prepare(plan));
      native.switchStore();
      break;
  }
  const before = await Effect.runPromise(planState.appliedPlans.resolvePlan(plan.id));
  const inventory = await Effect.runPromise(native.inventoryFor().load(plan.root));

  const result = await Effect.runPromise(Effect.result(operations.apply(plan, { reconcile: false })));

  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
  expect(native.writes).toEqual([]);
  expect(await Effect.runPromise(planState.appliedPlans.resolvePlan(plan.id))).toEqual(before);
  expect(await Effect.runPromise(native.inventoryFor().load(plan.root))).toEqual(inventory);
});

test("#4426 teardown refuses to send a native delete when the marker changes during inspection", async () => {
  const native = fixture(firstUuid);
  const { operations } = native.assemble();
  const original = await Effect.runPromise(native.podmanStorage.read());
  if (original === undefined) throw new Error("Fixture has no storage marker.");
  native.seedPlan({ ...appliedPlanRecord(plan), engineIdentity: original });
  native.switchBeforeDelete();

  const result = await Effect.runPromise(
    Effect.result(operations.bringDown({ app: plan.id }, { containers: "remove", volumes: false })),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
  expect(native.requests.filter((request) => request.startsWith("GET /networks/"))).toHaveLength(1);
  expect(native.writes).toEqual([]);
});

test.each(["direct", "interleaved"] as const)(
  "nested proof for a replacement store cannot authorize a native mutation on it (%s)",
  async (nesting) => {
    const native = fixture(otherUuid, true);
    const { operations } = native.assemble();
    const original = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
    const replacement = await Effect.runPromise(native.podmanStorage.read());
    if (original === undefined || replacement === undefined)
      throw new Error("Fixture has no storage marker.");
    const remove = withTeardownStorage(
      { providerId, identity: replacement },
      operations.removeArtifact({ providerId, ref: "existing-image" }),
    );

    const result = await Effect.runPromise(
      Effect.result(
        withTeardownStorage(
          { providerId, identity: original },
          nesting === "direct"
            ? remove
            : withTeardownStorage({ providerId: "another-provider", identity: replacement }, remove),
        ),
      ),
    );

    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
    expect(native.writes).toEqual([]);
  },
);

test.each(["scoped proof", "supplied engine claim"] as const)(
  "%s does not authorize planful teardown without an app holding",
  async (proof) => {
    const native = fixture(firstUuid);
    const { operations } = native.assemble(true);
    const identity = await Effect.runPromise(native.podmanStorage.read());
    if (identity === undefined) throw new Error("Fixture has no storage marker.");
    const target = proof === "supplied engine claim" ? { ...plan, engineIdentity: identity } : plan;
    native.networks.set("lando-myapp", networkOwnershipLabels(plan));

    const result = await Effect.runPromise(
      Effect.result(
        withTeardownStorage(
          { providerId, identity },
          operations.bringDown({ app: plan.id, plan: target }, { containers: "remove", volumes: false }),
        ),
      ),
    );

    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
    expect(native.writes).toEqual([]);
    expect(native.networks.has("lando-myapp")).toBe(true);
  },
);

test.each(["absent", "replacement", "unbound"] as const)(
  "#4426 inventory-only cleanup does not delete against %s marker evidence",
  async (condition) => {
    const native = fixture(condition === "absent" ? undefined : otherUuid);
    const { operations } = native.assemble();
    const original = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
    if (original === undefined) throw new Error("Fixture has no storage marker.");
    await Effect.runPromise(
      native.inventoryFor(condition === "unbound" ? undefined : original).prepare(plan),
    );
    const before = await Effect.runPromise(native.inventoryFor().load(plan.root));

    const result = await Effect.runPromise(
      Effect.result(operations.cleanupOwnedResources(plan.root, { volumes: true })),
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        operation: condition === "absent" ? "storage-identity" : "resource-ownership",
      },
    });
    expect(native.requests).toEqual([`GET /volumes/${markerName}`]);
    expect(await Effect.runPromise(native.inventoryFor().load(plan.root))).toEqual(before);
  },
);

test("#4426 explicit local forget retires foreign and unbound records without contacting an absent store", async () => {
  const native = fixture(undefined);
  const { operations, planState } = native.assemble();
  const original = await Effect.runPromise(fixture(firstUuid).podmanStorage.read());
  if (original === undefined) throw new Error("Fixture has no storage marker.");
  native.seedPlan({ ...appliedPlanRecord(plan), engineIdentity: original });
  await Effect.runPromise(native.inventoryFor(original).prepare(plan));
  await Effect.runPromise(native.inventoryFor().prepare(plan));

  const released = await Effect.runPromise(
    native.inventoryFor().forgetUnverifiedStorageRecords(plan.root, [plan.id]),
  );
  await Effect.runPromise(planState.appliedPlans.forgetPlan(plan.id));

  expect(released.map(({ engine }) => engine)).toEqual([original, undefined]);
  expect(await Effect.runPromise(native.inventoryFor().load(plan.root))).toBeUndefined();
  expect(await Effect.runPromise(planState.appliedPlans.resolvePlan(plan.id))).toBeUndefined();
  expect(
    await Effect.runPromise(operations.cleanupOwnedResources(plan.root, { volumes: false })),
  ).toMatchObject({
    servicesRemoved: [],
    networksRemoved: 0,
    volumesRemoved: { data: 0, cache: 0 },
  });
  expect(native.requests).toEqual([]);
});
