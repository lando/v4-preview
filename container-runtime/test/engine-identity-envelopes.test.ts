import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ProviderId, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Schema } from "effect";
import { makeAppliedPlanStore } from "../src/applied-state.ts";
import { AppliedPlan, AppliedPlans } from "../src/applied-state-codec.ts";
import { ResourceOwnershipInventory, makeResourceOwnershipStore } from "../src/resource-ownership.ts";
import { resourcesForPlan } from "../src/resource-ownership-inventory.ts";

const root = AbsolutePath.make("/apps/storage");
const stateRoot = AbsolutePath.make("/provider-state");
const appId = AppId.make("storage");
const ownerKey = appIdentityKey("owner", root);
const legacy = { fingerprint: "a".repeat(64), endpoint: "unix:///podman.sock" };
const storage = { ...legacy, fingerprint: `podman-storage-v1:${"b".repeat(64)}` };
const setup = () => {
  const files = makeTestStateStore();
  const state = makePluginStateStore(files.service, stateRoot, {
    enforce: async () => undefined,
    verify: async () => undefined,
  });
  return { files, state };
};

const layouts = [
  {
    providerId: "lando",
    layout: "per-app",
    store: makeAppliedPlanStore({ providerId: "lando", layout: "per-app" }),
  },
  {
    providerId: "podman",
    layout: "record",
    store: makeAppliedPlanStore({ providerId: "podman", layout: "record" }),
  },
] as const;

for (const { providerId, layout, store } of layouts) {
  const perApp = layout === "per-app";
  const location = perApp
    ? { namespace: "applied-plans", key: `${appId}.json` }
    : { key: "applied-plans.json" };
  const plan = makeAppPlanFixture({ id: appId, root, provider: ProviderId.make(providerId) });
  test(`the v28 ${layout} applied-plan reader refuses a newly persisted storage identity`, async () => {
    const { state } = setup();
    const realized = { ...plan, engineIdentity: storage };
    await Effect.runPromise(store.persistAppliedPlan(state, realized));
    expect(await Effect.runPromise(store.loadAppliedPlanStrict(state, appId))).toMatchObject({
      engineIdentity: storage,
    });

    // The version check must refuse even when the old decoder could read the payload.
    const oldReader = await Effect.runPromise(
      state.open({ ...location, schema: Schema.Unknown, version: 28, codec: "json" }),
    );

    expect(await Effect.runPromise(Effect.flip(oldReader.get))).toMatchObject({
      reason: "newer-version",
      storedVersion: 30,
      supportedVersion: 28,
    });
  });

  test(`a v28 ${layout} applied plan loads without changing its legacy claim or bytes`, async () => {
    const { state, files } = setup();
    const record = appliedPlanRecord({ ...plan, engineIdentity: legacy });
    const data = perApp
      ? Schema.encodeSync(AppliedPlan)(record)
      : Schema.encodeSync(AppliedPlans)({ [appId]: record });
    const path = AbsolutePath.make(
      perApp ? `${stateRoot}/applied-plans/${appId}.json` : `${stateRoot}/applied-plans.json`,
    );
    const bytes = JSON.stringify({ version: 28, data });
    await Effect.runPromise(files.writeRaw(path, bytes));

    expect(await Effect.runPromise(store.inspectAppliedPlan(state, appId))).toEqual({
      status: "readable",
      plan: record,
    });
    expect(new TextDecoder().decode((await Effect.runPromise(files.readRaw(path))) ?? undefined)).toBe(bytes);
  });
}

const ownershipLocation = { namespace: "resource-ownership", key: `${ownerKey}.json` };

test("the v4 inventory reader refuses newly persisted storage ownership", async () => {
  const { state } = setup();
  const plan = makeAppPlanFixture({ id: appId, root, provider: ProviderId.make("podman") });
  const store = makeResourceOwnershipStore("podman", state, storage);
  await Effect.runPromise(store.prepare(plan));
  expect(await Effect.runPromise(store.load(root))).toMatchObject({ groups: [{ engine: storage }] });

  const oldReader = await Effect.runPromise(
    state.open({ ...ownershipLocation, schema: ResourceOwnershipInventory, version: 4, codec: "json" }),
  );

  expect(await Effect.runPromise(Effect.flip(oldReader.get))).toMatchObject({
    reason: "newer-version",
    storedVersion: 5,
    supportedVersion: 4,
  });
});

test("reading a v4 inventory preserves its legacy claims and leaves its bytes alone", async () => {
  const { state, files } = setup();
  const providerId = ProviderId.make("podman");
  const resources = resourcesForPlan(makeAppPlanFixture({ id: appId, root, provider: providerId }));
  const stored = {
    appRoot: root,
    ownerKey,
    providerId,
    appIds: [appId],
    groups: [{ engine: legacy, resources: resources.slice(0, 1) }, { resources: resources.slice(1) }],
  };
  const path = AbsolutePath.make(`${stateRoot}/resource-ownership/${ownerKey}.json`);
  const bytes = JSON.stringify({ version: 4, data: stored });
  await Effect.runPromise(files.writeRaw(path, bytes));

  const store = makeResourceOwnershipStore("podman", state, storage);

  expect(await Effect.runPromise(store.load(root))).toEqual(stored);
  expect(new TextDecoder().decode((await Effect.runPromise(files.readRaw(path))) ?? undefined)).toBe(bytes);
});
