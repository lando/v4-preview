import { expect, test } from "bun:test";
import { AbsolutePath, AppId, appliedPlanRecord } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../scripts/test-preload-teardown.ts";
import { networkOwnershipLabels } from "../src/native-ownership.ts";
import {
  firstUuid,
  fixture,
  otherUuid,
  providerId,
} from "./support/container-provider-storage-placement-fixture.ts";

test.each([
  "connected",
  "foreign-only inventory",
  "no applied plan",
  "unbound applied plan",
  "foreign supplied plan",
  "different supplied app",
  "changed marker",
  "keep applied plan",
  "stop",
] as const)("planful global destroy with mixed storage evidence: %s", async (holding) => {
  const native = fixture(firstUuid, false, AbsolutePath.make(makeProcessTestDir("lando-mixed-storage-")));
  const { operations, planState } = native.assemble(true);
  const current = await Effect.runPromise(native.podmanStorage.read());
  const foreign = await Effect.runPromise(fixture(otherUuid).podmanStorage.read());
  if (current === undefined || foreign === undefined) throw new Error("Fixture has no storage marker.");
  const global = makeAppPlanFixture({
    id: AppId.make("global"),
    name: "global",
    slug: "global",
    provider: providerId,
    services: {},
  });
  const applied = { ...appliedPlanRecord(global), engineIdentity: current };
  const currentStore = native.inventoryFor(current);
  const foreignStore = native.inventoryFor(foreign);
  await Effect.runPromise(foreignStore.prepare(global));
  if (holding !== "foreign-only inventory") await Effect.runPromise(currentStore.prepare(global));
  if (holding !== "no applied plan")
    await Effect.runPromise(
      native.persistPlan(holding === "unbound applied plan" ? appliedPlanRecord(global) : applied),
    );
  const inventory = await Effect.runPromise(currentStore.load(global.root));
  const foreignGroup = inventory?.groups.find((group) => group.engine?.fingerprint === foreign.fingerprint);
  if (foreignGroup === undefined) throw new Error("Fixture has no persisted foreign group.");
  if (holding === "changed marker") native.switchStore();

  const supplied =
    holding === "foreign supplied plan"
      ? { ...applied, engineIdentity: foreign }
      : holding === "different supplied app"
        ? { ...applied, id: AppId.make("another-app") }
        : applied;
  native.networks.set("lando-global", networkOwnershipLabels(supplied));
  const result = await Effect.runPromise(
    Effect.result(
      operations.bringDown(
        { app: global.id, plan: supplied },
        holding === "stop"
          ? { containers: "stop" }
          : { containers: "remove", volumes: false, removeState: holding !== "keep applied plan" },
      ),
    ),
  );
  if (holding !== "connected") {
    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
    expect(native.writes).toEqual([]);
    expect(native.networks.has("lando-global")).toBe(true);
    expect(await Effect.runPromise(currentStore.load(global.root))).toEqual(inventory);
    return;
  }

  expect(result).toMatchObject({ _tag: "Success", success: { kind: "removed" } });
  expect(native.networks.has("lando-global")).toBe(false);
  const cleanup = await Effect.runPromise(
    operations.cleanupOwnedResources(global.root, { appIds: [global.id], volumes: false }),
  );
  expect(cleanup.skipped).toMatchObject([{ appId: global.id, kind: "network", resource: "lando-global" }]);
  expect(native.writes).toEqual(["/networks/lando-global"]);
  expect(await Effect.runPromise(planState.appliedPlans.resolvePlan(global.id))).toBeUndefined();
  expect((await Effect.runPromise(currentStore.load(global.root)))?.groups).toEqual([foreignGroup]);
});
