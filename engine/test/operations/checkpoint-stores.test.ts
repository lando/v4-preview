import { expect, test } from "bun:test";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import {
  AbsoluteContainerPath,
  AbsolutePath,
  AppCheckpointInfo,
  AppId,
  PortablePath,
  type ServiceName,
  landoServiceStoreName,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { seedTargetStore } from "../../src/operations/checkpoint-seed-selection.ts";
import {
  selectCheckpointRestore,
  selectCheckpointStores,
} from "../../src/operations/checkpoint-selection.ts";
import { checkpointStores, defaultCheckpointStores } from "../../src/operations/checkpoint-stores.ts";
import { alpha, beta, checkpointPlan, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";

const root = AbsolutePath.make("/tmp/checkpoint-inventory");
const mount = (store: string, path: string) => ({
  type: "volume" as const,
  store,
  target: PortablePath.make(path),
  readOnly: false,
});

const boundFiles = async () => {
  const app = {
    type: "bind",
    role: "app",
    source: root,
    target: PortablePath.make("/app"),
    readOnly: false,
    realization: "passthrough",
  } as const;
  const database = (name: ServiceName) =>
    makeServicePlanFixture({ name, mounts: [app], sqlite: { path: `${name}.sqlite` } });
  const plan = makeAppPlanFixture({
    root,
    services: {
      [alpha]: database(alpha),
      [beta]: database(beta),
      [peer]: makeServicePlanFixture({ name: peer, mounts: [app] }),
    },
  });
  const owner = planAppIdentity(plan);
  const member = (service: ServiceName) => {
    const store = sqliteSnapshotStore(`${service}.sqlite`);
    return {
      service,
      store,
      handle: { ownerKey: owner.ownerKey, id: service, store: { app: plan.id, store } },
    };
  };
  const checkpoint = AppCheckpointInfo.make({
    owner,
    dataName: plan.id,
    id: crypto.randomUUID(),
    createdAt: DateTime.makeUnsafe("2026-12-28T00:00:00Z"),
    recoveryReason: "manual",
    members: [member(alpha), member(beta)],
  });
  return { stores: await Effect.runPromise(checkpointStores(plan)), checkpoint };
};

test("filtered capture selects only the service's declared SQLite file but retains all bind holders", async () => {
  const { stores } = await boundFiles();
  const selected = await Effect.runPromise(selectCheckpointStores(stores, { services: [beta] }));
  expect(selected.map(({ store }) => store)).toEqual([sqliteSnapshotStore("beta.sqlite")]);
  expect(selected[0]?.holders).toEqual([alpha, beta, peer]);
});

test("filtered restore leaves the other service's SQLite file alone despite the shared app bind", async () => {
  const { stores, checkpoint } = await boundFiles();
  const selected = await Effect.runPromise(selectCheckpointRestore(checkpoint, stores, [alpha]));
  expect(selected.map(({ member }) => member.store)).toEqual([sqliteSnapshotStore("alpha.sqlite")]);
  expect(selected[0]?.store.holders).toEqual([alpha, beta, peer]);
});

test("a bind-only service has no matching store even alongside a valid service filter", async () => {
  const { stores, checkpoint } = await boundFiles();
  const services = [alpha, peer];
  const capture = await Effect.runPromise(Effect.result(selectCheckpointStores(stores, { services })));
  const restore = await Effect.runPromise(
    Effect.result(selectCheckpointRestore(checkpoint, stores, services)),
  );
  for (const result of [capture, restore])
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "store-selection" } });
});

test.each(["/app/other", "/app/data"])(
  "only the deepest mount decides file-only advice (subpath at %s)",
  async (target) => {
    const plan = checkpointPlan(root, "sqlite-on-volume");
    const app = plan.services[alpha];
    if (app === undefined) throw new Error("Missing SQLite service.");
    const sqlite = { path: "data/db/example.sqlite" };
    const mounts = [
      ...app.mounts.filter((mount) => mount.type === "bind"),
      mount(storeA, "/app/data/db"),
      { ...mount(storeA, target), subpath: "other" },
    ];
    const stores = await Effect.runPromise(
      checkpointStores({
        ...plan,
        services: { ...plan.services, [alpha]: { ...app, sqlite, mounts } },
      }),
    );
    const result = await Effect.runPromise(Effect.flip(selectCheckpointStores(stores, { stores: [storeA] })));
    expect(result.reason).toBe("overlapping-stores");
    expect(result.remediation).toContain(`--store ${sqliteSnapshotStore(sqlite.path)}`);
  },
);

test("selecting a second holder finds the same SQLite file for capture and restore, never its whole volume", async () => {
  const plan = checkpointPlan(root, "sqlite-on-volume");
  const stores = await Effect.runPromise(checkpointStores(plan));
  const store = sqliteSnapshotStore("data/example.sqlite");
  const selected = await Effect.runPromise(
    selectCheckpointStores(stores, { services: [peer], stores: [store] }),
  );
  expect(selected).toMatchObject([{ service: alpha, store, physical: storeA, holders: [alpha, peer] }]);
  const owner = planAppIdentity(plan);
  const checkpoint = AppCheckpointInfo.make({
    owner,
    dataName: plan.id,
    id: crypto.randomUUID(),
    createdAt: DateTime.makeUnsafe("2026-12-28T00:00:00Z"),
    recoveryReason: "manual",
    members: [
      {
        service: alpha,
        store,
        handle: { ownerKey: owner.ownerKey, id: "sqlite", store: { app: plan.id, store } },
      },
    ],
  });
  const restored = await Effect.runPromise(selectCheckpointRestore(checkpoint, stores, [peer]));
  expect(restored.map(({ store }) => store)).toEqual(selected);
});

const sqliteOnSecondVolume = (name: ServiceName) => {
  const app = checkpointPlan(root, "sqlite-on-volume").services[alpha];
  if (app === undefined) throw new Error("Missing SQLite service.");
  return makeServicePlanFixture({
    ...app,
    name,
    mounts: app.mounts.map((entry) => (entry.type === "volume" ? { ...entry, store: storeB } : entry)),
  });
};

test("a server database volume also cannot replace another service's declared SQLite file", async () => {
  const plan = checkpointPlan(root, "postgres");
  const stores = await Effect.runPromise(
    checkpointStores({
      ...plan,
      services: { ...plan.services, [alpha]: sqliteOnSecondVolume(alpha) },
    }),
  );
  const result = await Effect.runPromise(Effect.flip(selectCheckpointStores(stores, { stores: [storeB] })));
  expect(result).toMatchObject({ reason: "overlapping-stores", message: expect.stringContaining(storeB) });
});

test("when two services use the same relative SQLite path, the suggested file selection identifies one", async () => {
  const plan = checkpointPlan(root, "sqlite-on-volume");
  const stores = await Effect.runPromise(
    checkpointStores({
      ...plan,
      services: { ...plan.services, [beta]: sqliteOnSecondVolume(beta) },
    }),
  );
  const result = await Effect.runPromise(Effect.flip(selectCheckpointStores(stores, { stores: [storeA] })));
  const file = sqliteSnapshotStore("data/example.sqlite");
  expect(result.remediation).toContain(`--store ${file}`);
  expect(result.remediation).toContain(`--service ${alpha}`);
  const selected = await Effect.runPromise(
    selectCheckpointStores(stores, { stores: [file], services: [alpha] }),
  );
  expect(selected).toMatchObject([{ service: alpha, kind: "sqlite", physical: storeA }]);
});

test("persisted homes and global stores stay excluded, and even SQLite inherits its backing agent-state exclusion", async () => {
  const id = AppId.make("checkpoint");
  const agent = landoServiceStoreName(id, alpha, "agent-state");
  const plan = makeAppPlanFixture({
    id,
    root,
    services: {
      [alpha]: makeServicePlanFixture({
        name: alpha,
        sqlite: { path: "private/site.sqlite" },
        home: { state: "persisted", target: AbsoluteContainerPath.make("/home/app"), store: "home" },
        mounts: [
          {
            type: "bind",
            role: "app",
            source: root,
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "passthrough",
          },
          mount(agent, "/app/private"),
          mount("home", "/home/app"),
          mount("global", "/cache"),
          mount(storeA, "/data"),
        ],
      }),
    },
    stores: [
      { name: "global", kind: "cache", scope: "global" },
      { name: "home", kind: "data", scope: "service" },
      { name: agent, kind: "data", scope: "service" },
      { name: storeA, kind: "data", scope: "app" },
    ],
  });
  const stores = await Effect.runPromise(checkpointStores(plan));
  const sqlite = sqliteSnapshotStore("private/site.sqlite");
  expect(stores.map(({ store }) => store)).toEqual([agent, storeA, sqlite]);
  expect(defaultCheckpointStores(stores).map(({ store }) => store)).toEqual([storeA]);
  const normal = await Effect.runPromise(selectCheckpointStores(stores, { allowAgentState: true }));
  expect(normal.map(({ store }) => store)).toEqual([storeA]);
  const refused = await Effect.runPromise(Effect.flip(selectCheckpointStores(stores, { stores: [sqlite] })));
  expect(refused.reason).toBe("store-selection");
  const explicit = await Effect.runPromise(
    selectCheckpointStores(stores, { stores: [sqlite], allowAgentState: true }),
  );
  expect(explicit).toMatchObject([{ service: alpha, store: sqlite, kind: "sqlite", physical: agent }]);
});

test("seed pairing matches the source owner's destination and subpath even when the target has another primary holder", async () => {
  const source = makeAppPlanFixture({
    services: {
      [beta]: makeServicePlanFixture({ name: beta, mounts: [{ ...mount("old", "/data"), subpath: "db" }] }),
    },
    stores: [{ name: "old", kind: "data", scope: "app" }],
  });
  const target = makeAppPlanFixture({
    services: {
      [alpha]: makeServicePlanFixture({ name: alpha, mounts: [mount("new", "/shared")] }),
      [beta]: makeServicePlanFixture({ name: beta, mounts: [{ ...mount("new", "/data"), subpath: "db" }] }),
    },
    stores: [{ name: "new", kind: "data", scope: "app" }],
  });
  const [member] = await Effect.runPromise(checkpointStores(source));
  if (member === undefined) throw new Error("Missing source volume.");
  const candidates = await Effect.runPromise(checkpointStores(target));
  const match = await Effect.runPromise(seedTargetStore(target, member, candidates));
  expect(match).toMatchObject({ service: alpha, physical: "new", holders: [alpha, beta] });
  const other = makeAppPlanFixture({
    ...target,
    services: { [beta]: makeServicePlanFixture({ name: beta, mounts: [mount("new", "/data")] }) },
  });
  const refusal = await Effect.runPromise(
    Effect.flip(seedTargetStore(other, member, await Effect.runPromise(checkpointStores(other)))),
  );
  expect(refusal.reason).toBe("store-incompatible");
});
