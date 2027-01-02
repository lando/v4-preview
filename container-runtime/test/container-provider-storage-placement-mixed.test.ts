import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../scripts/test-preload-teardown.ts";
import { containerOwnershipLabels, networkOwnershipLabels } from "../src/native-ownership.ts";
import { withTeardownStorage } from "../src/provider-assembly.ts";
import type { AdoptionBatch } from "../src/resource-ownership-inventory.ts";
import {
  firstUuid,
  fixture,
  otherUuid,
  plan,
  providerId,
} from "./support/container-provider-storage-placement-fixture.ts";

type NativeAdoption = Extract<AdoptionBatch["receipts"][number], { readonly nativeId: string }>;

const adoption = (
  appRoot: AbsolutePath,
  previousAppId: AppId,
  receipt: Omit<NativeAdoption, "appRoot" | "dataRoot" | "providerId">,
): AdoptionBatch => {
  const dataRoot = AbsolutePath.make("/fixture-lando-data");
  return { previousAppId, dataRoot, receipts: [{ ...receipt, appRoot, dataRoot, providerId }] };
};

test.each([
  "connected",
  "foreign-only inventory",
  "connected adoption only",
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
  if (holding === "connected adoption only") {
    await Effect.runPromise(
      currentStore.recordAdoption(
        global.root,
        adoption(global.root, global.id, {
          kind: "network",
          nativeName: "lando-global",
          nativeId: "lando-global",
          appId: global.id,
        }),
        [],
      ),
    );
  } else if (holding !== "foreign-only inventory") await Effect.runPromise(currentStore.prepare(global));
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

test.each([
  ["mixed foreign", "storage proof", "removed"],
  ["mixed unbound", "storage proof", "removed"],
  ["adoption receipt", "storage proof", "removed"],
  ["no inventory", "direct", "removed"],
  ["mixed foreign", "direct", "storage-identity"],
  ["mixed foreign", "other provider proof", "storage-identity"],
  ["mixed foreign", "stop", "storage-identity"],
  ["mixed foreign", "applied receipt", "storage-identity"],
  ["foreign only", "storage proof", "storage-identity"],
  ["connected sibling", "storage proof", "storage-identity"],
  ["different root", "storage proof", "storage-identity"],
  ["previous app ID only", "storage proof", "storage-identity"],
  ["mixed foreign", "switch after inspect", "storage-identity"],
  ["mixed foreign", "live owner mismatch", "bringDownObserved"],
] as const)("observed container teardown: %s, %s → %s", async (holding, mode, expected) => {
  const native = fixture(firstUuid, false, AbsolutePath.make(makeProcessTestDir("lando-mixed-observed-")));
  const current = await Effect.runPromise(native.podmanStorage.read());
  const foreign = await Effect.runPromise(fixture(otherUuid).podmanStorage.read());
  if (current === undefined || foreign === undefined) throw new Error("Fixture has no storage marker.");
  const currentStore = native.inventoryFor(current);
  const siblingId = AppId.make("sibling");
  const service = ServiceName.make("web");
  const containerId = "observed-id";
  const containerPath = `/containers/${containerId}`;

  if (holding !== "no inventory") {
    await Effect.runPromise(
      native.inventoryFor(holding === "mixed unbound" ? undefined : foreign).prepare(plan),
    );
    if (holding === "mixed foreign" || holding === "mixed unbound")
      await Effect.runPromise(currentStore.prepare(plan));
    if (holding === "connected sibling")
      await Effect.runPromise(currentStore.prepare({ ...plan, id: siblingId, slug: "sibling" }));
    if (holding === "different root")
      await Effect.runPromise(currentStore.prepare({ ...plan, root: AbsolutePath.make("/another-root") }));
    if (holding === "adoption receipt" || holding === "previous app ID only")
      await Effect.runPromise(
        currentStore.recordAdoption(
          plan.root,
          adoption(plan.root, holding === "previous app ID only" ? plan.id : siblingId, {
            kind: "container",
            nativeName: "observed-web",
            nativeId: containerId,
            appId: holding === "previous app ID only" ? siblingId : plan.id,
          }),
          [],
        ),
      );
  }
  if (mode === "applied receipt")
    await Effect.runPromise(native.persistPlan({ ...appliedPlanRecord(plan), engineIdentity: current }));
  const before = await Effect.runPromise(currentStore.load(plan.root));
  const observed: ServiceRuntimeInfo = {
    app: plan.id,
    appRoot: plan.root,
    providerId,
    containerId,
    service,
    status: "running",
    publications: { status: "unknown" },
  };
  const labels = containerOwnershipLabels(
    mode === "live owner mismatch" ? { ...plan, id: siblingId } : plan,
    service,
  );
  const container: { status: "running" | "exited" | "removed"; inspected: boolean; writes: number } = {
    status: "running",
    inspected: false,
    writes: 0,
  };
  const { operations } = native.assemble(true, ({ method, path }) =>
    Effect.sync(() => {
      if (method !== "GET" && method !== "HEAD") container.writes++;
      if (method === "GET" && path === `${containerPath}/json` && container.status !== "removed") {
        container.inspected = true;
        if (mode === "switch after inspect") native.switchStore();
        return {
          status: 200,
          body: JSON.stringify({
            Id: containerId,
            Name: "/observed-web",
            Config: { Labels: labels },
            State: { Status: container.status, ExitCode: 0 },
          }),
        };
      }
      if (method === "POST" && path === `${containerPath}/stop` && container.status === "running") {
        container.status = "exited";
        return { status: 204, body: "" };
      }
      if (method === "DELETE" && path.split("?", 1)[0] === containerPath && container.status === "exited") {
        container.status = "removed";
        return { status: 204, body: "" };
      }
      throw new Error(`Unexpected native request: ${method} ${path}`);
    }),
  );

  const action = operations.bringDownObserved(observed, mode === "stop" ? "stop" : "remove");
  const result = await Effect.runPromise(
    Effect.result(
      mode === "direct"
        ? action
        : withTeardownStorage(
            {
              providerId: mode === "other provider proof" ? "another-provider" : providerId,
              identity: current,
            },
            action,
          ),
    ),
  );

  if (expected === "removed") {
    expect(result).toMatchObject({ _tag: "Success", success: { action: "removed", containerId } });
    expect(container.status).toBe("removed");
  } else {
    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: expected } });
    expect(container.status).toBe("running");
    expect(container.writes).toBe(0);
    if (mode === "switch after inspect" || mode === "live owner mismatch")
      expect(container.inspected).toBe(true);
  }
  expect(native.writes).toEqual([]);
  expect(await Effect.runPromise(currentStore.load(plan.root))).toEqual(before);
});
