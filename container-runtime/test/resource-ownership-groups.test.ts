import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type EngineIdentity,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Schema } from "effect";
import { ResourceOwnershipInventory, makeResourceOwnershipStore } from "../src/resource-ownership.ts";
import { resourcesForPlan } from "../src/resource-ownership-inventory.ts";

const root = AbsolutePath.make("/apps/grouped");
const providerId = ProviderId.make("test");

const planFor = (id: string, stores: AppPlan["stores"] = []): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make(id),
    name: id,
    slug: id,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: providerId,
    services: {
      [ServiceName.make("web")]: makeServicePlanFixture({
        type: "compose",
        provider: providerId,
        artifact: { kind: "ref", ref: "alpine:3.20" },
      }),
    },
    stores,
  });

const engine = (fingerprint: string, endpoint: string): EngineIdentity => ({ fingerprint, endpoint });

const storeAt = (identity: EngineIdentity | undefined, state: ReturnType<typeof makeTestStateStore>) =>
  makeResourceOwnershipStore(
    "test",
    makePluginStateStore(state.service, AbsolutePath.make("/data"), {
      enforce: async () => undefined,
      verify: async () => undefined,
    }),
    identity,
  );

const membersOf = (
  inventory: { readonly groups: readonly { readonly resources: readonly unknown[] }[] } | undefined,
) => inventory?.groups.flatMap((group) => group.resources) ?? [];

test("apply on another engine records a second group and keeps the first engine's records", async () => {
  const state = makeTestStateStore();
  const app = planFor("shared-name", [{ name: "data", scope: "app", kind: "data" }]);
  await Effect.runPromise(storeAt(engine("engine-a", "unix:///a.sock"), state).prepare(app));
  await Effect.runPromise(
    storeAt(engine("engine-a", "unix:///a.sock"), state).recordAdoption(
      root,
      { dataRoot: AbsolutePath.make("/data"), previousAppId: app.id, receipts: [] },
      [],
    ),
  );
  await Effect.runPromise(storeAt(engine("engine-b", "tcp://b:2376"), state).prepare(app));

  const recorded = await Effect.runPromise(storeAt(undefined, state).load(root));
  expect(recorded?.groups).toHaveLength(2);
  const byFingerprint = new Map(recorded?.groups.map((group) => [group.engine?.fingerprint, group]));
  expect([...byFingerprint.keys()]).toEqual(["engine-a", "engine-b"]);
  expect(byFingerprint.get("engine-a")?.adoptions).toHaveLength(1);
  expect(byFingerprint.get("engine-b")?.adoptions).toBeUndefined();
  // The same app produced the same native names on both engines, so neither group swallows the other.
  expect(membersOf(recorded)).toHaveLength((byFingerprint.get("engine-a")?.resources.length ?? 0) * 2);
});

test("apply on a replacement engine at the same endpoint records a new group", async () => {
  const state = makeTestStateStore();
  const app = planFor("replaced");
  await Effect.runPromise(storeAt(engine("before-reset", "unix:///desktop.sock"), state).prepare(app));
  await Effect.runPromise(storeAt(engine("after-reset", "unix:///desktop.sock"), state).prepare(app));

  const recorded = await Effect.runPromise(storeAt(undefined, state).load(root));
  expect(recorded?.groups.map((group) => group.engine?.fingerprint)).toEqual(["before-reset", "after-reset"]);
  // The surviving group reports the endpoint currently used to reach it.
  expect(recorded?.groups[1]?.engine?.endpoint).toBe("unix:///desktop.sock");
});

test("a provider with no identity writes the unattributed group and leaves attributed groups alone", async () => {
  const state = makeTestStateStore();
  const app = planFor("mixed-identity");
  await Effect.runPromise(storeAt(engine("engine-a", "unix:///a.sock"), state).prepare(app));
  const before = await Effect.runPromise(storeAt(undefined, state).load(root));
  await Effect.runPromise(storeAt(undefined, state).prepare(app));

  const recorded = await Effect.runPromise(storeAt(undefined, state).load(root));
  const attributed = recorded?.groups.find((group) => group.engine?.fingerprint === "engine-a");
  expect(attributed?.resources).toEqual(before?.groups[0]?.resources);
  expect(recorded?.groups).toHaveLength(2);
  expect(recorded?.groups.some((group) => group.engine === undefined)).toBe(true);
});

test("prepare moves only same-key members out of the unattributed group", async () => {
  const state = makeTestStateStore();
  const app = planFor("moved");
  await Effect.runPromise(storeAt(undefined, state).prepare(app));
  const before = await Effect.runPromise(storeAt(undefined, state).load(root));
  expect(before?.groups).toHaveLength(1);

  await Effect.runPromise(storeAt(engine("engine-a", "unix:///a.sock"), state).prepare(app));
  const recorded = await Effect.runPromise(storeAt(undefined, state).load(root));
  expect(recorded?.groups).toHaveLength(1);
  expect(recorded?.groups[0]?.engine?.fingerprint).toBe("engine-a");
  expect(membersOf(recorded)).toEqual(membersOf(before));
});

test.each([1, 2, 3] as const)(
  "a version %d inventory loads as one unattributed group and round-trips at version 4",
  async (version) => {
    const state = makeTestStateStore();
    const ownerKey = appIdentityKey("owner", root);
    const file = AbsolutePath.make(join("/data", "resource-ownership", `${ownerKey}.json`));
    const app = planFor("legacy");
    const data = {
      appRoot: root,
      ownerKey,
      providerId,
      appIds: [app.id],
      resources: resourcesForPlan(app),
      ...(version === 3
        ? {
            adoptions: [{ dataRoot: AbsolutePath.make("/data"), previousAppId: app.id, receipts: [] }],
          }
        : {}),
    };
    await Effect.runPromise(state.writeRaw(file, JSON.stringify({ version, data })));

    const store = storeAt(engine("engine-a", "unix:///a.sock"), state);
    const loaded = await Effect.runPromise(store.loadRecord(`${ownerKey}.json`));
    expect(loaded?.groups).toHaveLength(1);
    expect(loaded?.groups[0]?.engine).toBeUndefined();
    expect(loaded?.groups[0]?.resources).toHaveLength(resourcesForPlan(app).length);
    // An unattributed group makes no claim, so it behaves as before: this engine may still act on it.
    const owned = await Effect.runPromise(store.loadOwned(root));
    expect([...(owned?.resources ?? [])]).toEqual([...(loaded?.groups[0]?.resources ?? [])]);
    expect(await Effect.runPromise(store.loadForeign(root))).toEqual([]);

    await Effect.runPromise(store.prepare(app));
    const rewritten = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(4), data: ResourceOwnershipInventory })),
    )(new TextDecoder().decode((await Effect.runPromise(state.readRaw(file))) ?? undefined));
    expect(rewritten.version).toBe(4);
    // Every resource the apply re-declared is now attributed to the engine that answered.
    const attributed = rewritten.data.groups.filter((group) => group.engine?.fingerprint === "engine-a");
    expect(attributed.flatMap((group) => group.resources)).toHaveLength(resourcesForPlan(app).length);
    // A version 3 adoption record survives the migration as an unattributed record.
    expect(rewritten.data.groups.flatMap((group) => group.adoptions ?? [])).toHaveLength(
      version === 3 ? 1 : 0,
    );
  },
);

test("a newer inventory version fails with the upgrade remediation", async () => {
  const state = makeTestStateStore();
  const ownerKey = appIdentityKey("owner", root);
  const file = AbsolutePath.make(join("/data", "resource-ownership", `${ownerKey}.json`));
  await Effect.runPromise(
    state.writeRaw(
      file,
      JSON.stringify({
        version: 5,
        data: { appRoot: root, ownerKey, providerId, appIds: [], groups: [] },
      }),
    ),
  );

  const failure = await Effect.runPromise(
    Effect.flip(storeAt(engine("engine-a", "unix:///a.sock"), state).load(root)),
  );
  expect(failure.operation).toBe("resource-ownership");
  expect(failure.remediation).toContain("newer Lando");
});

test("the summary of a two-group inventory lists every member once", async () => {
  const state = makeTestStateStore();
  const app = planFor("summarized", [{ name: "data", scope: "app", kind: "data" }]);
  await Effect.runPromise(storeAt(engine("engine-a", "unix:///a.sock"), state).prepare(app));
  await Effect.runPromise(storeAt(engine("engine-b", "tcp://b:2376"), state).prepare(app));

  const summary = await Effect.runPromise(storeAt(engine("engine-b", "tcp://b:2376"), state).summary(root));
  const recorded = await Effect.runPromise(storeAt(undefined, state).load(root));
  expect(summary?.members).toHaveLength(membersOf(recorded).length);
  const names = summary?.members?.map((member) => member.nativeName) ?? [];
  expect(new Set(names).size).toBe(names.length / 2);
});

test("the summary tells a shared cache from an app's own volume", async () => {
  const state = makeTestStateStore();
  const app = planFor("cached", [
    { name: "data", scope: "app", kind: "data" },
    { name: "lando-cache-node-packages", scope: "global", kind: "cache" },
  ]);
  const store = storeAt(engine("engine-a", "unix:///a.sock"), state);
  await Effect.runPromise(store.prepare(app));
  const summary = await Effect.runPromise(store.summary(root));
  expect(summary?.members?.filter((member) => member.kind === "volume")).toMatchObject([
    { nativeName: "data", volumeClass: "data", volumeScope: "app" },
    { nativeName: "lando-cache-node-packages", volumeClass: "cache", volumeScope: "global" },
  ]);
});
