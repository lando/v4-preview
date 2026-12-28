import { expect, test } from "bun:test";
import { ProviderUnavailableError, appliedStateVersionError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  ProviderId,
  ServiceName,
  appIdentityKey,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { makeOwnedResourcesCleanup } from "../src/resource-cleanup.ts";
import { type OwnedResource, makeResourceOwnershipStore } from "../src/resource-ownership.ts";
import { PlanfulVolumeCoverage } from "../src/teardown-volumes.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";

test.each([
  { creator: "test", status: 409, reason: "in use" },
  { creator: "test", status: 500, reason: "shared cache could not be safely removed" },
  {
    creator: "docker",
    status: undefined,
    reason: "shared cache was created by provider docker. Use that provider to purge it",
  },
])("shared cache skip ($reason) does not block app cleanup", async ({ creator, status, reason }) => {
  const root = AbsolutePath.make("/apps/consumer");
  const providerId = ProviderId.make("test");
  const appId = AppId.make("consumer");
  const plan = { root, provider: providerId, id: appId, extensions: {} };
  const owner = { appRoot: root, providerId, appId, ownerKey: appIdentityKey("owner", root) };
  const cache = { name: "shared", kind: "cache", scope: "global" } as const;
  const data = { name: "database", kind: "data", scope: "app" } as const;
  const store = makeResourceOwnershipStore(providerId);
  const volumes = new Map([
    [
      "shared",
      volumeCreationLabels(
        {
          ...plan,
          provider: ProviderId.make(creator),
          id: AppId.make("creator"),
          root: AbsolutePath.make("/apps/creator"),
        },
        cache,
      ),
    ],
    ["database", volumeCreationLabels(plan, data)],
  ]);
  let networkPresent = true;
  const cleanup = makeOwnedResourcesCleanup({
    ctx: { providerId, remediation: "Retry.", env: {} },
    endpointNamespace: "test-daemon",
    store: {
      ...store,
      loadOwned: () =>
        Effect.succeed({
          adoptions: [],
          resources: [
            {
              ...owner,
              identityDigest: "cache",
              kind: "volume",
              nativeName: cache.name,
              volumeClass: cache.kind,
              volumeScope: cache.scope,
            },
            {
              ...owner,
              identityDigest: "data",
              kind: "volume",
              nativeName: data.name,
              volumeClass: data.kind,
              volumeScope: data.scope,
            },
            { ...owner, identityDigest: "net", kind: "network", nativeName: "private" },
          ],
        }),
      retire: () => Effect.void,
    },
    api: {
      request: ({ method, path }) =>
        Effect.sync(() => {
          if (path === "/networks/private") {
            if (method === "GET")
              return { status: 200, body: JSON.stringify({ Name: "private", Id: "private" }) };
            networkPresent = false;
            return { status: 204, body: "" };
          }
          if (path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
          const name = path.slice("/volumes/".length);
          if (method === "GET")
            return { status: 200, body: JSON.stringify({ Name: name, Labels: volumes.get(name) }) };
          if (name === "shared" && status !== undefined) return { status, body: "volume is in use" };
          volumes.delete(name);
          return { status: 204, body: "" };
        }),
    },
  });
  const result = await Effect.runPromise(
    cleanup(root, { volumes: true, purgeCaches: true }).pipe(Effect.provide(makeTestStateStore().layer)),
  );
  expect(result).toMatchObject({
    networksRemoved: 1,
    volumesRemoved: { data: 1, cache: 0 },
    skipped: [{ appId, kind: "volume", resource: "shared", reason }],
  });
  expect([...volumes.keys()]).toEqual(["shared"]);
  expect(networkPresent).toBe(false);
});

test("planful volume coverage still retires an already-removed app volume", async () => {
  const root = AbsolutePath.make("/apps/owned");
  const appId = AppId.make("app");
  const providerId = ProviderId.make("test");
  const owner = {
    appRoot: root,
    ownerKey: appIdentityKey("owner", root),
    appId,
    providerId,
    identityDigest: "digest",
  };
  const volume: OwnedResource = {
    ...owner,
    kind: "volume",
    nativeName: "data",
    volumeClass: "data",
    volumeScope: "app",
  };
  const retired: OwnedResource[] = [];
  const cleanup = makeOwnedResourcesCleanup({
    ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
    endpointNamespace: "test-daemon",
    store: {
      ...makeResourceOwnershipStore("test"),
      loadOwned: () => Effect.succeed({ adoptions: [], resources: [volume] }),
      retire: (_root, resource) =>
        Effect.sync(() => {
          retired.push(resource);
        }),
    },
    api: {
      request: () => Effect.succeed({ status: 404, body: "" }),
    },
  });
  const result = await Effect.runPromise(
    cleanup(root, { volumes: true }).pipe(
      Effect.provideService(PlanfulVolumeCoverage, { provider: "test", app: appId }),
      Effect.provide(makeTestStateStore().layer),
    ),
  );
  expect(retired).toEqual([volume]);
  expect(result).toEqual({
    servicesRemoved: [],
    networksRemoved: 0,
    volumesRemoved: { data: 0, cache: 0 },
  });
});

test.each([204, 404])(
  "inventory cleanup removes anonymous volumes but retains named volumes with volumes:false (HTTP %d)",
  async (status) => {
    const root = AbsolutePath.make("/apps/owned");
    const owner = {
      appRoot: root,
      ownerKey: "owner",
      appId: AppId.make("app"),
      providerId: ProviderId.make("test"),
      identityDigest: "digest",
    };
    const container: OwnedResource = {
      ...owner,
      kind: "container",
      nativeName: "owned-container",
      service: ServiceName.make("web"),
    };
    const volume: OwnedResource = {
      ...owner,
      kind: "volume",
      nativeName: "retained-data",
      volumeClass: "data",
      volumeScope: "app",
    };
    const calls: EngineHttpRequest[] = [];
    const retired: OwnedResource[] = [];
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
      store: {
        ...makeResourceOwnershipStore("test"),
        loadOwned: () => Effect.succeed({ adoptions: [], resources: [container, volume] }),
        retire: (_root, resource) =>
          Effect.sync(() => {
            retired.push(resource);
          }),
      },
      api: {
        request: (request) =>
          Effect.sync(() => {
            calls.push(request);
            return request.method === "GET"
              ? {
                  status: 200,
                  body: JSON.stringify({
                    Id: "raw/id%2F",
                    Config: {
                      Labels: {
                        "dev.lando.app": "app",
                        "dev.lando.app-root": root,
                        "dev.lando.service": "web",
                      },
                    },
                  }),
                }
              : { status, body: "" };
          }),
      },
    });
    const result = await Effect.runPromise(cleanup(root, { volumes: false }));
    expect(calls).toEqual([
      { method: "GET", path: "/containers/owned-container/json" },
      { method: "DELETE", path: "/containers/raw%2Fid%252F?force=true&v=true" },
    ]);
    expect(retired).toEqual([container]);
    expect(result).toEqual({
      servicesRemoved: status === 204 ? [container.service] : [],
      networksRemoved: 0,
      volumesRemoved: { data: 0, cache: 0 },
    });
  },
);

const ownershipFixture = (input: {
  readonly kind?: "container" | "volume" | "network";
  readonly labels?: Readonly<Record<string, string>>;
  readonly freshLabels?: Readonly<Record<string, string>>;
  readonly recheckAbsent?: boolean;
  readonly status?: number;
  readonly transport?: boolean;
  readonly missingInventory?: boolean;
  readonly missingNativeId?: boolean;
  readonly appliedState?: ProviderUnavailableError | ReturnType<typeof appliedStateVersionError>;
}) => {
  const root = AbsolutePath.make("/apps/owned");
  const owner = {
    appRoot: root,
    ownerKey: appIdentityKey("owner", root),
    appId: AppId.make("app"),
    providerId: ProviderId.make("test"),
    identityDigest: "digest",
  };
  const resource: OwnedResource =
    input.kind === "volume"
      ? { ...owner, kind: "volume", nativeName: "data", volumeClass: "data", volumeScope: "app" }
      : input.kind === "network"
        ? { ...owner, kind: "network", nativeName: "private" }
        : { ...owner, kind: "container", nativeName: "container", service: ServiceName.make("web") };
  const labels =
    input.kind === "volume"
      ? {
          "dev.lando.app": "app",
          "dev.lando.volume-owner": root,
          "dev.lando.volume-selector": `test:app:${owner.ownerKey}:data`,
          "dev.lando.scope": "app",
          "dev.lando.volume-instance": "one",
        }
      : input.kind === "network"
        ? {
            "dev.lando.app": "app",
            "dev.lando.app-root": root,
            "dev.lando.owner": owner.ownerKey,
            "dev.lando.provider": "test",
          }
        : { "dev.lando.app": "app", "dev.lando.app-root": root, "dev.lando.service": "web" };
  const calls: EngineHttpRequest[] = [];
  const retired: OwnedResource[] = [];
  let inspections = 0;
  const { appliedState } = input;
  const cleanup = makeOwnedResourcesCleanup({
    ...(appliedState === undefined ? {} : { checkAppliedState: () => Effect.fail(appliedState) }),
    ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
    endpointNamespace: "test-daemon",
    store: {
      ...makeResourceOwnershipStore("test"),
      loadOwned: () =>
        Effect.succeed(input.missingInventory ? undefined : { adoptions: [], resources: [resource] }),
      retire: (_root, resource) =>
        Effect.sync(() => {
          retired.push(resource);
        }),
    },
    api: {
      request: (request) => {
        calls.push(request);
        if (request.method === "GET") {
          inspections++;
          if (input.recheckAbsent === true && inspections > 1)
            return Effect.succeed({ status: 404, body: "" });
          const observedLabels =
            inspections > 1
              ? { ...labels, ...input.labels, ...input.freshLabels }
              : { ...labels, ...input.labels };
          return Effect.succeed({
            status: 200,
            body: JSON.stringify({
              ...(input.missingNativeId ? {} : { Id: "exact-id" }),
              Name: resource.nativeName,
              Labels: observedLabels,
              Config: { Labels: observedLabels },
            }),
          });
        }
        return input.transport
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "test",
                operation: "delete",
                message: "unreachable",
                remediation: "Retry cleanup.",
              }),
            )
          : Effect.succeed({ status: input.status ?? 204, body: "" });
      },
    },
  });
  return {
    calls,
    retired,
    run: () =>
      Effect.runPromise(
        cleanup(root, { volumes: true }).pipe(Effect.provide(makeTestStateStore().layer), Effect.result),
      ),
  };
};

for (const input of [
  { status: 500 },
  { transport: true },
  { labels: { "dev.lando.app-root": "/apps/same-name-other-root" } },
  { labels: { "dev.lando.provider": "podman" } },
  { labels: { "dev.lando.owner": "other-owner" } },
  { labels: { "dev.lando.role": "data-helper" } },
  { labels: { "dev.lando.scratch": "TRUE" } },
  { labels: { "dev.lando.scratch": "TRUE", "dev.lando.scratch-id": "other" } },
  { kind: "network", labels: { "dev.lando.owner": "other-owner" } },
  { kind: "volume", labels: { "dev.lando.volume-owner": "/apps/other" } },
  { kind: "volume", labels: { "dev.lando.volume-selector": "test:app:wrong:data" } },
] as const) {
  test(`inventory retains unresolved ownership or deletion ${JSON.stringify(input)}`, async () => {
    const fixture = ownershipFixture(input);
    expect(await fixture.run()).toMatchObject({ _tag: "Failure" });
    expect(fixture.retired).toEqual([]);
    if ("labels" in input || "freshLabels" in input)
      expect(fixture.calls.some((call) => call.method === "DELETE")).toBe(false);
  });
}

test("inventory leaves a replaced app volume alone", async () => {
  const fixture = ownershipFixture({ kind: "volume", freshLabels: { "dev.lando.volume-instance": "two" } });
  expect(await fixture.run()).toMatchObject({
    _tag: "Success",
    success: { skipped: [{ resource: "data", reason: "volume changed after enumeration" }] },
  });
  expect(fixture.retired).toEqual([]);
  expect(fixture.calls.some(({ method }) => method === "DELETE")).toBe(false);
});

test("inventory retires an app volume deleted after enumeration", async () => {
  // Given a recorded app volume whose re-inspection finds it already gone.
  const fixture = ownershipFixture({ kind: "volume", recheckAbsent: true });

  // When owned-resource cleanup runs with volume deletion requested.
  const outcome = await fixture.run();

  // Then the volume is neither skipped nor deleted, and its ownership record is retired.
  expect(outcome).toMatchObject({
    _tag: "Success",
    success: {
      servicesRemoved: [],
      networksRemoved: 0,
      volumesRemoved: { data: 0, cache: 0 },
    },
  });
  if (outcome._tag === "Success") expect(outcome.success.skipped).toBeUndefined();
  expect(fixture.retired).toMatchObject([{ kind: "volume", nativeName: "data" }]);
  expect(fixture.calls.some(({ method }) => method === "DELETE")).toBe(false);
});

test("an inventory container refusal names the container and the label that failed", async () => {
  // Given a recorded container whose live provider label contradicts the acting provider.
  const fixture = ownershipFixture({ labels: { "dev.lando.provider": "podman" } });
  // When / Then
  expect(await fixture.run()).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ProviderUnavailableError",
      operation: "resource-ownership",
      details: { label: "dev.lando.provider" },
    },
  });
});

test("an inventory container refusal names a container the runtime reports without a native id", async () => {
  // Given a recorded container whose inspection carries matching labels but no id.
  const fixture = ownershipFixture({ missingNativeId: true });
  // When
  const outcome = await fixture.run();
  // Then the refusal names the container and nothing is deleted.
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ProviderUnavailableError",
      operation: "resource-ownership",
      details: { container: "container" },
    },
  });
  expect(fixture.calls.some((call) => call.method === "DELETE")).toBe(false);
});

test("missing ownership inventory authorizes no native discovery or deletion", async () => {
  const fixture = ownershipFixture({ missingInventory: true });
  expect(await fixture.run()).toMatchObject({
    _tag: "Success",
    success: {
      servicesRemoved: [],
      volumesRemoved: { data: 0, cache: 0 },
      networksRemoved: 0,
    },
  });
  expect(fixture.calls).toEqual([]);
});

for (const kind of ["container", "volume"] as const)
  test(`a protected applied-state skip keeps its tag and remediation for a ${kind}`, async () => {
    const newer = appliedStateVersionError({
      path: "/state/app.json",
      storedVersion: 99,
      supportedVersion: 1,
      appId: "app",
      providerId: "test",
      operation: "applied-state.read",
      scope: "app",
    });
    const unreadable = new ProviderUnavailableError({
      providerId: "test",
      operation: "applied-state.read",
      message: "Applied state is unreadable.",
      remediation: "Restore the applied-state record.",
    });
    for (const error of [newer, unreadable]) {
      const fixture = ownershipFixture({ kind, appliedState: error });
      expect(await fixture.run()).toMatchObject({
        _tag: "Success",
        success: {
          skipped: [{ reason: error.message, errorTag: error._tag, remediation: error.remediation }],
        },
      });
      expect(fixture.calls).toEqual([]);
      expect(fixture.retired).toEqual([]);
    }
  });

test.each([
  { releaseCaches: true, cacheKept: false },
  { releaseCaches: false, cacheKept: true },
])(
  "a mixed inventory retires its shared cache member only when caches are released (releaseCaches: $releaseCaches), never touching the cache volume",
  async ({ releaseCaches, cacheKept }) => {
    // Given an inventory holding an app data volume and a shared global cache member.
    const appId = AppId.make("scratch-mixed-abcdef");
    const root = AbsolutePath.make("/data/scratch/scratch-mixed-abcdef/root");
    const providerId = ProviderId.make("test");
    const store = makeResourceOwnershipStore(
      providerId,
      makePluginStateStore(makeTestStateStore().service, AbsolutePath.make("/state"), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
    );
    const cache = { name: "lando-cache-composer", kind: "cache", scope: "global" } as const;
    await Effect.runPromise(
      store.prepare(
        makeAppPlanFixture({
          id: appId,
          name: appId,
          slug: appId,
          provider: providerId,
          root,
          identity: planAppIdentity({ root }),
          services: {},
          stores: [{ name: "data", kind: "data", scope: "app" }, cache],
        }),
      ),
    );
    const requests: string[] = [];
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
      endpointNamespace: "test-daemon",
      store,
      api: {
        request: ({ method, path }) =>
          Effect.sync(() => {
            requests.push(`${method} ${path}`);
            return { status: 404, body: "" };
          }),
      },
    });

    // When the app's owned resources are cleaned up without purging caches.
    await Effect.runPromise(
      cleanup(root, { volumes: true, purgeCaches: false, releaseCaches, appIds: [appId] }).pipe(
        Effect.provide(makeTestStateStore().layer),
      ),
    );

    // Then a released cache member leaves with the rest of the inventory, and the cache volume is never inspected.
    const remaining = await Effect.runPromise(store.load(root));
    expect(
      remaining?.groups.flatMap((group) => group.resources).map((resource) => resource.nativeName) ?? [],
    ).toEqual(cacheKept ? [cache.name] : []);
    expect(requests).toContain("GET /volumes/data");
    expect(requests.some((request) => request.includes(cache.name))).toBe(false);
  },
);
