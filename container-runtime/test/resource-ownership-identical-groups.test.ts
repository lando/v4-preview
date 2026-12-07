import { expect, test } from "bun:test";
import { engineEndpointDisplay } from "@lando/sdk/engine-placement";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type EngineIdentity,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Effect } from "effect";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { makeOwnedResourcesCleanup } from "../src/resource-cleanup.ts";
import { makeResourceOwnershipStore } from "../src/resource-ownership.ts";

const root = AbsolutePath.make("/apps/identical");
const providerId = ProviderId.make("test");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
  source: "test",
  runtime: 4 as const,
};
const engineA: EngineIdentity = { fingerprint: "a".repeat(64), endpoint: "unix:///a.sock" };
const engineB: EngineIdentity = { fingerprint: "b".repeat(64), endpoint: "unix:///b.sock" };

const plan: AppPlan = {
  id: AppId.make("app"),
  name: "app",
  slug: "app",
  root,
  identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
  provider: providerId,
  services: {
    [ServiceName.make("web")]: {
      name: ServiceName.make("web"),
      type: "compose",
      provider: providerId,
      artifact: { kind: "ref", ref: "alpine:3.20" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {},
    },
  },
  stores: [{ name: "data", kind: "data", scope: "app" }],
  routes: [],
  fileSync: [],
  metadata,
  extensions: {},
};

/**
 * Both engines hold the same app's records, so every native name and identity digest is identical
 * across the two groups. Only the group says which engine holds a member.
 */
const fixture = async () => {
  const state = makeTestStateStore();
  const storeFor = (engine: EngineIdentity | undefined) =>
    makeResourceOwnershipStore(
      "test",
      makePluginStateStore(state.service, AbsolutePath.make("/data"), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
      engine,
    );
  const adoption = {
    dataRoot: AbsolutePath.make("/data"),
    previousAppId: AppId.make("app"),
    receipts: [
      {
        kind: "container" as const,
        nativeName: "lando-app--web",
        nativeId: "adopted-on-a",
        dataRoot: AbsolutePath.make("/data"),
        providerId,
        appRoot: root,
        appId: AppId.make("app"),
      },
    ],
  };
  await Effect.runPromise(storeFor(engineA).prepare(plan));
  await Effect.runPromise(storeFor(engineA).recordAdoption(root, adoption, []));
  await Effect.runPromise(storeFor(engineB).prepare(plan));
  const file = state
    .snapshot()
    .keys()
    .find((path) => path.includes("resource-ownership"));
  if (file === undefined) throw new Error("expected an inventory file");
  return { state, storeFor, file: AbsolutePath.make(file) };
};

const groupFor = async (store: ReturnType<typeof makeResourceOwnershipStore>, fingerprint: string) => {
  const inventory = await Effect.runPromise(store.load(root));
  return inventory?.groups.find((group) => group.engine?.fingerprint === fingerprint);
};

const cleanupWith = (store: ReturnType<typeof makeResourceOwnershipStore>, calls: EngineHttpRequest[]) =>
  makeOwnedResourcesCleanup({
    ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
    store,
    api: {
      request: (request) =>
        Effect.sync(() => {
          calls.push(request);
          if (request.method !== "GET") return { status: 204, body: "" };
          if (request.path.includes("/volumes/")) return { status: 404, body: "" };
          if (request.path.includes("/networks/")) return { status: 404, body: "" };
          return {
            status: 200,
            body: JSON.stringify({
              Id: "container-id",
              Name: "lando-app--web",
              Config: {
                Labels: {
                  "dev.lando.app": "app",
                  "dev.lando.app-root": root,
                  "dev.lando.service": "web",
                },
              },
            }),
          };
        }),
    },
  });

test("cleanup on one engine leaves an identical group on another engine byte-identical", async () => {
  const { storeFor, state, file } = await fixture();
  const before = await Effect.runPromise(storeFor(engineB).load(root));
  const foreignBefore = before?.groups.find((group) => group.engine?.fingerprint === "a".repeat(64));
  const bytesBefore = JSON.stringify(foreignBefore);
  expect(foreignBefore?.resources).toHaveLength(3);
  expect(foreignBefore?.adoptions).toHaveLength(1);

  const result = await Effect.runPromise(cleanupWith(storeFor(engineB), [])(root, { volumes: true }));
  expect(result.skipped?.length).toBe(3);

  const raw = await Effect.runPromise(state.readRaw(file));
  const after = JSON.parse(new TextDecoder().decode(raw ?? undefined));
  const foreignAfter = after.data.groups.find(
    (group: { engine?: { fingerprint: string } }) => group.engine?.fingerprint === "a".repeat(64),
  );
  expect(foreignAfter).toEqual(JSON.parse(bytesBefore ?? "null"));
  expect(engineEndpointDisplay(engineA.endpoint)).toBe("unix:///a.sock");
});

test("a 404 during cleanup retires only the connected group's member", async () => {
  const { storeFor } = await fixture();
  const calls: EngineHttpRequest[] = [];
  await Effect.runPromise(
    makeOwnedResourcesCleanup({
      ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
      store: storeFor(engineB),
      api: {
        request: (request: EngineHttpRequest) =>
          Effect.sync(() => {
            calls.push(request);
            return { status: 404, body: "" };
          }),
      },
    })(root, { volumes: true }),
  );
  const foreign = await groupFor(storeFor(engineB), "a".repeat(64));
  expect(foreign?.resources.map((resource) => resource.nativeName).sort()).toEqual([
    "data",
    "lando-app",
    "lando-app--web",
  ]);
  expect(foreign?.adoptions).toHaveLength(1);
});

test("an explicit forget drops only the foreign group, never the identical connected one", async () => {
  const { storeFor } = await fixture();
  const released = await Effect.runPromise(storeFor(engineB).forgetForeign(root, [AppId.make("app")]));
  expect(released.map((entry) => entry.engine.fingerprint)).toEqual(["a".repeat(64)]);
  expect(released[0]?.resources.sort()).toEqual(["data", "lando-app", "lando-app--web"]);
  const mine = await groupFor(storeFor(engineB), "b".repeat(64));
  expect(mine?.resources.map((resource) => resource.nativeName).sort()).toEqual([
    "data",
    "lando-app",
    "lando-app--web",
  ]);
  // The foreign record keeps only the "this data root was checked" marker, never a resource claim.
  const waived = await groupFor(storeFor(engineB), "a".repeat(64));
  expect(waived?.resources).toEqual([]);
  expect(waived?.adoptions?.flatMap((batch) => batch.receipts)).toEqual([]);
});

test("forgetting one engine's group keeps another engine's identical group", async () => {
  const { storeFor } = await fixture();
  const released = await Effect.runPromise(storeFor(engineA).forgetEngine(root));
  expect(released.sort()).toEqual(["data", "lando-app", "lando-app--web"]);
  expect(await groupFor(storeFor(engineB), "a".repeat(64))).toBeUndefined();
  const mine = await groupFor(storeFor(engineB), "b".repeat(64));
  expect(mine?.resources.map((resource) => resource.nativeName).sort()).toEqual([
    "data",
    "lando-app",
    "lando-app--web",
  ]);
  expect(mine?.adoptions).toBeUndefined();
});
