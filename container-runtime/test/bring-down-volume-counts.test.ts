import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Deferred, Effect, Fiber } from "effect";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpResponse } from "../src/engine-api.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { podmanVolumeCreationLabels } from "../src/podman/bring-up.ts";
import { volumeSelectorValue } from "../src/podman/volume-prune.ts";
import { VOLUME_OWNER_LABEL, VOLUME_SELECTOR_LABEL } from "../src/volume-ownership.ts";
import { networkPlan } from "./authored-network-fixture.ts";
import { storageMarkerName } from "./support/fake-engine-assets.ts";

const stores: AppPlan["stores"] = [
  { name: "app-data", kind: "data", scope: "app" },
  { name: "cache-store", kind: "cache", scope: "app" },
  { name: "global-data", kind: "data", scope: "global" },
];
const plan: AppPlan = makeAppPlanFixture({
  ...networkPlan,
  stores,
  primaryService: networkPlan.primaryService,
});

interface Recorded {
  readonly requests: ReadonlyArray<string>;
}

const apiFor = (options: {
  readonly labels: boolean;
  readonly extra?: AppPlan["stores"];
  readonly listed?: { name: string; labels: Readonly<Record<string, string>> };
}): Recorded & {
  readonly api: {
    readonly request: (request: { method: string; path: string }) => Effect.Effect<EngineHttpResponse>;
  };
} => {
  const requests: string[] = [];
  const volumes = new Map(
    (options.labels ? [...stores, ...(options.extra ?? [])] : []).map((store) => [
      store.name,
      podmanVolumeCreationLabels(plan, store),
    ]),
  );
  if (options.listed) volumes.set(options.listed.name, options.listed.labels);
  return {
    requests,
    api: {
      request: (request) =>
        Effect.sync((): EngineHttpResponse => {
          requests.push(`${request.method} ${request.path}`);
          if (request.method === "GET" && request.path.startsWith("/containers/json?"))
            return { status: 200, body: "[]" };
          if (request.path === "/volumes")
            return {
              status: 200,
              body: JSON.stringify({ Volumes: [...volumes].map(([Name, Labels]) => ({ Name, Labels })) }),
            };
          if (request.path.startsWith("/volumes/")) {
            const name = decodeURIComponent(request.path.slice("/volumes/".length));
            if (request.method !== "GET") return { status: volumes.delete(name) ? 204 : 404, body: "" };
            const labels = volumes.get(name);
            return labels === undefined
              ? { status: 404, body: "{}" }
              : {
                  status: 200,
                  body: JSON.stringify({
                    Name: name,
                    Labels: labels,
                  }),
                };
          }
          return { status: 404, body: "{}" };
        }),
    },
  };
};

test("bring-down reports removed named volumes by storage class, never by option intent", async () => {
  const recorded = apiFor({ labels: true });
  const result = await Effect.runPromise(
    bringDown(plan, {
      ctx: { providerId: "docker", remediation: "Retry.", env: {} },
      dialect: dockerLifecycleDialect,
      volumes: true,
      purgeCaches: true,
      api: recorded.api,
      endpointNamespace: "test-daemon",
    }).pipe(Effect.provide(makeTestStateStore().layer)),
  );

  expect(result.volumesRemoved).toEqual({ data: 1, cache: 1 });
  expect(recorded.requests).toContain("DELETE /volumes/app-data");
  expect(recorded.requests).toContain("DELETE /volumes/cache-store");
  expect(recorded.requests).not.toContain("DELETE /volumes/global-data");
});

test("bring-down reports a class with nothing present as zero even when its flag was set", async () => {
  const recorded = apiFor({ labels: false });
  const result = await Effect.runPromise(
    bringDown(plan, {
      ctx: { providerId: "docker", remediation: "Retry.", env: {} },
      dialect: dockerLifecycleDialect,
      volumes: true,
      api: recorded.api,
    }),
  );

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(recorded.requests.some((request) => request.startsWith("DELETE"))).toBe(false);
});

test("#2550 Podman cleanup removes unplanned app data but not a shared cache or the storage marker", async () => {
  const recorded = apiFor({
    labels: true,
    extra: [
      { name: "old-data", scope: "app", kind: "data" },
      { name: "old-cache", scope: "global", kind: "cache" },
      { name: storageMarkerName, scope: "app", kind: "data" },
    ],
  });
  const result = await Effect.runPromise(
    bringDown(plan, {
      ctx: { providerId: "docker", remediation: "Retry.", env: {} },
      dialect: libpodLifecycleDialect,
      volumes: true,
      purgeCaches: true,
      api: recorded.api,
      endpointNamespace: "test-daemon",
    }).pipe(Effect.provide(makeTestStateStore().layer)),
  );

  expect(result.volumesRemoved).toEqual({ data: 2, cache: 1 });
  expect(recorded.requests).toContain("DELETE /volumes/old-data");
  expect(recorded.requests).not.toContain("DELETE /volumes/old-cache");
  expect(recorded.requests.some((request) => request.endsWith(`/volumes/${storageMarkerName}`))).toBe(false);
});

// Caches created before class ownership carry their first app's coherent ownership pair.
const creatorStampedCacheLabels = (creator: AppPlan, store: AppPlan["stores"][number]) => ({
  ...podmanVolumeCreationLabels(creator, store),
  "dev.lando.app": String(creator.id),
  [VOLUME_OWNER_LABEL]: creator.root,
  [VOLUME_SELECTOR_LABEL]: volumeSelectorValue({
    providerId: creator.provider,
    appId: String(creator.id),
    ownerKey: appIdentityKey("owner", creator.root),
    volumeClass: "cache",
  }),
});

test.each([
  { held: false, labels: "class" },
  { held: true, labels: "class" },
  { held: false, labels: "creator-stamped" },
  { held: true, labels: "creator-stamped" },
] as const)(
  "a different app can purge a planned global cache unless a container holds it (held=$held, labels=$labels)",
  async ({ held, labels: labelForm }) => {
    const store = { name: "lando-cache-composer", scope: "global", kind: "cache" } as const;
    const creator = { ...plan, stores: [store] };
    const consumer = { ...creator, id: AppId.make("consumer"), root: AbsolutePath.make("/other/app") };
    let retained = true;
    const labels =
      labelForm === "class"
        ? podmanVolumeCreationLabels(creator, store)
        : creatorStampedCacheLabels(creator, store);
    const result = await Effect.runPromise(
      bringDown(consumer, {
        ctx: { providerId: consumer.provider, remediation: "Retry.", env: {} },
        dialect: dockerLifecycleDialect,
        endpointNamespace: "test-daemon",
        purgeCaches: true,
        api: {
          request: ({ method, path }) =>
            Effect.sync(() => {
              if (path === "/volumes")
                return {
                  status: 200,
                  body: JSON.stringify({ Volumes: [{ Name: store.name, Labels: labels }] }),
                };
              if (path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
              if (path === `/volumes/${store.name}` && retained) {
                if (method === "DELETE") {
                  if (held) return { status: 409, body: '{"message":"volume is in use"}' };
                  retained = false;
                  return { status: 204, body: "" };
                }
                return { status: 200, body: JSON.stringify({ Name: store.name, Labels: labels }) };
              }
              return { status: 404, body: "{}" };
            }),
        },
      }).pipe(Effect.provide(makeTestStateStore().layer)),
    );
    expect(result.volumesRemoved.cache).toBe(held ? 0 : 1);
    expect(retained).toBe(held);
    expect(result.skipped).toEqual(
      held ? [{ appId: consumer.id, kind: "volume", resource: store.name, reason: "in use" }] : undefined,
    );
  },
);

test.each([
  { scenario: "class", provider: "lando", override: {}, verified: true },
  { scenario: "creator-stamped", provider: "lando", override: {}, verified: true },
  {
    scenario: "conflicting provider",
    provider: "lando",
    override: { "dev.lando.provider": "other" },
    verified: false,
  },
  {
    scenario: "missing generation",
    provider: "lando",
    override: { "dev.lando.volume-instance": "" },
    verified: false,
  },
  { scenario: "wrong store", provider: "lando", override: { "dev.lando.store": "other" }, verified: false },
  { scenario: "unsafe name", provider: "bad\nname", override: {}, verified: false },
])(
  "retains a shared cache from another provider ($scenario)",
  async ({ scenario, provider, override, verified }) => {
    const store = { name: "lando-cache-node-packages", scope: "global", kind: "cache" } as const;
    const creator = { ...plan, provider: ProviderId.make(provider) };
    const createLabels =
      scenario === "creator-stamped" ? creatorStampedCacheLabels : podmanVolumeCreationLabels;
    const labels = { ...createLabels(creator, store), ...override };
    const { api, requests } = apiFor({ labels: false, listed: { name: store.name, labels } });
    const result = await Effect.runPromise(
      bringDown(
        { ...plan, stores: [store] },
        {
          ctx: { providerId: plan.provider, remediation: "Retry.", env: {} },
          dialect: dockerLifecycleDialect,
          purgeCaches: true,
          endpointNamespace: "test-daemon",
          api,
        },
      ).pipe(Effect.provide(makeTestStateStore().layer)),
    );
    expect(result.volumesRemoved.cache).toBe(0);
    expect(requests).not.toContain(`GET /volumes/${store.name}`);
    expect(requests).not.toContain(`DELETE /volumes/${store.name}`);
    expect(result.skipped?.[0]?.reason).toBe(
      verified
        ? "shared cache was created by provider lando. Use that provider to purge it"
        : "shared cache ownership could not be verified",
    );
  },
);

test("a late volume and a same-name replacement survive the locked snapshot", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const enumerated = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const store = { name: "old-data", scope: "app", kind: "data" } as const;
      const late = { ...store, name: "late-data" };
      const volumes = new Map([[store.name as string, podmanVolumeCreationLabels(plan, store)]]);
      const fiber = yield* bringDown(
        { ...plan, stores: [] },
        {
          ctx: { providerId: plan.provider, remediation: "Retry.", env: {} },
          endpointNamespace: "test-daemon",
          volumes: true,
          api: {
            request: ({ method, path }) =>
              Effect.gen(function* () {
                if (path === "/volumes")
                  return {
                    status: 200,
                    body: JSON.stringify({
                      Volumes: [...volumes].map(([Name, Labels]) => ({ Name, Labels })),
                    }),
                  };
                if (path.startsWith("/containers/json?")) {
                  yield* Deferred.succeed(enumerated, undefined);
                  yield* Deferred.await(resume);
                  return { status: 200, body: "[]" };
                }
                const name = path.slice("/volumes/".length);
                const labels = path.startsWith("/volumes/") ? volumes.get(name) : undefined;
                if (labels === undefined) return { status: 404, body: "{}" };
                if (method === "DELETE") {
                  volumes.delete(name);
                  return { status: 204, body: "" };
                }
                return { status: 200, body: JSON.stringify({ Name: name, Labels: labels }) };
              }),
          },
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(enumerated);
      volumes.set(store.name, podmanVolumeCreationLabels(plan, store));
      volumes.set(late.name, podmanVolumeCreationLabels(plan, late));
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(fiber);
      expect(result.volumesRemoved.data).toBe(0);
      expect([...volumes.keys()]).toEqual([store.name, late.name]);
    }).pipe(Effect.provide(makeTestStateStore().layer)),
  );
});

test("a volume removed after enumeration is retired without a skip", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const enumerated = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const store = { name: "old-data", scope: "app", kind: "data" } as const;
      const volumes = new Map([[store.name as string, podmanVolumeCreationLabels(plan, store)]]);
      const requests: string[] = [];
      const fiber = yield* bringDown(
        { ...plan, stores: [] },
        {
          ctx: { providerId: plan.provider, remediation: "Retry.", env: {} },
          endpointNamespace: "test-daemon",
          volumes: true,
          api: {
            request: ({ method, path }) =>
              Effect.gen(function* () {
                requests.push(`${method} ${path}`);
                if (path === "/volumes")
                  return {
                    status: 200,
                    body: JSON.stringify({
                      Volumes: [...volumes].map(([Name, Labels]) => ({ Name, Labels })),
                    }),
                  };
                if (path.startsWith("/containers/json?")) {
                  yield* Deferred.succeed(enumerated, undefined);
                  yield* Deferred.await(resume);
                  return { status: 200, body: "[]" };
                }
                const name = path.slice("/volumes/".length);
                const labels = path.startsWith("/volumes/") ? volumes.get(name) : undefined;
                if (labels === undefined) return { status: 404, body: "{}" };
                if (method === "DELETE") {
                  volumes.delete(name);
                  return { status: 204, body: "" };
                }
                return { status: 200, body: JSON.stringify({ Name: name, Labels: labels }) };
              }),
          },
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(enumerated);
      volumes.delete(store.name);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(fiber);
      expect(result.volumesRemoved.data).toBe(0);
      expect(result.skipped ?? []).toEqual([]);
      expect(requests.some((request) => request.startsWith("DELETE"))).toBe(false);
    }).pipe(Effect.provide(makeTestStateStore().layer)),
  );
});

test("destroy removes this root's historical unlabeled volume and leaves a peer root's labeled volume", async () => {
  const dataRoot = AbsolutePath.make("/data/local");
  const peerRoot = AbsolutePath.make("/data/peer");
  const oldStore = { name: "app-data", kind: "data", scope: "app" } as const;
  const newStore = { ...oldStore, name: "new-data" };
  const peerStore = { ...oldStore, name: "peer-data" };
  const local: AppPlan = makeAppPlanFixture({
    ...plan,
    identity: {
      appRoot: plan.root,
      ownerKey: appIdentityKey("owner", plan.root),
      dataRoot,
    },
    stores: [oldStore, newStore],
    primaryService: plan.primaryService,
  });
  const peer: AppPlan = makeAppPlanFixture({
    ...local,
    identity: {
      appRoot: local.root,
      ownerKey: appIdentityKey("owner", local.root),
      dataRoot: peerRoot,
    },
    stores: [peerStore],
    primaryService: local.primaryService,
  });
  // Historical: ownership-complete, no data-root label, still named in this plan.
  const historical = {
    ...podmanVolumeCreationLabels(
      { ...local, identity: { appRoot: local.root, ownerKey: appIdentityKey("owner", local.root) } },
      oldStore,
    ),
  };
  const peerLabels = podmanVolumeCreationLabels(peer, peerStore);
  expect(peerLabels[LANDO_DATA_ROOT_LABEL]).toBe(peerRoot);
  const volumes = new Map<string, Readonly<Record<string, string>>>([
    ["app-data", historical],
    ["new-data", podmanVolumeCreationLabels(local, newStore)],
    ["peer-data", peerLabels],
  ]);
  const deleted: string[] = [];
  const result = await Effect.runPromise(
    bringDown(local, {
      adoptionReceipts: [
        {
          kind: "volume",
          nativeName: oldStore.name,
          dataRoot,
          appRoot: local.root,
          appId: local.id,
          providerId: local.provider,
          volumeInstance: historical["dev.lando.volume-instance"],
        },
      ],
      ctx: { providerId: "docker", remediation: "Retry.", env: {} },
      dialect: dockerLifecycleDialect,
      volumes: true,
      endpointNamespace: "test-daemon",
      api: {
        request: ({ method, path }) =>
          Effect.sync(() => {
            if (method === "GET" && path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
            if (path === "/volumes")
              return {
                status: 200,
                body: JSON.stringify({
                  Volumes: [...volumes].map(([Name, Labels]) => ({ Name, Labels })),
                }),
              };
            if (path.startsWith("/volumes/")) {
              const name = decodeURIComponent(path.slice("/volumes/".length));
              const labels = volumes.get(name);
              if (labels === undefined) return { status: 404, body: "{}" };
              if (method === "DELETE") {
                deleted.push(name);
                volumes.delete(name);
                return { status: 204, body: "" };
              }
              return { status: 200, body: JSON.stringify({ Name: name, Labels: labels }) };
            }
            return { status: 404, body: "{}" };
          }),
      },
    }).pipe(Effect.provide(makeTestStateStore().layer)),
  );
  expect(result.volumesRemoved).toEqual({ data: 2, cache: 0 });
  expect(deleted.sort()).toEqual(["app-data", "new-data"]);
  expect([...volumes.keys()]).toEqual(["peer-data"]);
});
