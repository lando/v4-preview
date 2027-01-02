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
import {
  assertDestroyCommandsPairProviders,
  makeAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { makeOwnedResourcesCleanup } from "../src/resource-cleanup.ts";
import { makeResourceOwnershipStore } from "../src/resource-ownership.ts";

const root = AbsolutePath.make("/apps/foreign");
const providerId = ProviderId.make("test");
const engineA: EngineIdentity = { fingerprint: "a".repeat(64), endpoint: "unix:///a.sock" };
const engineB: EngineIdentity = { fingerprint: "b".repeat(64), endpoint: "unix:///b.sock" };

const plan = (id: string, appRoot: AbsolutePath = root, provider: ProviderId = providerId): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make(id),
    name: id,
    slug: id,
    root: appRoot,
    identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    provider,
    services: {
      [ServiceName.make("web")]: makeServicePlanFixture({
        type: "compose",
        provider,
        artifact: { kind: "ref", ref: "alpine:3.20" },
      }),
    },
  });

const fixture = async (recorded = engineA) => {
  const state = makeTestStateStore();
  const storeFor = (engine: EngineIdentity | undefined, exact?: "exact") =>
    makeResourceOwnershipStore(
      "test",
      makePluginStateStore(state.service, AbsolutePath.make("/data"), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
      engine,
      exact === undefined ? undefined : {},
    );
  await Effect.runPromise(storeFor(recorded).prepare(plan("app")));
  return { state, storeFor };
};

const cleanupWith = (store: ReturnType<typeof makeResourceOwnershipStore>, calls: EngineHttpRequest[]) =>
  makeOwnedResourcesCleanup({
    ctx: { providerId: "test", remediation: "Retry cleanup.", env: {} },
    store,
    api: {
      request: (request) =>
        Effect.sync(() => {
          calls.push(request);
          // The plan's network is already gone; only the container is still there.
          if (request.path.includes("/networks/")) return { status: 404, body: "" };
          if (request.method === "GET")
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
          return { status: 204, body: "" };
        }),
    },
  });

test("cleanup refuses a root whose only records belong to another engine", async () => {
  const { storeFor } = await fixture();
  const calls: EngineHttpRequest[] = [];
  const failure = await Effect.runPromise(
    Effect.flip(cleanupWith(storeFor(engineB), calls)(root, { volumes: true })),
  );
  expect(failure).toMatchObject({ operation: "resource-ownership" });
  expect(failure.remediation.match(/`lando [^`]+`/gu)).toEqual([
    "`lando destroy --provider=test --keep-data --yes`",
    `\`lando destroy --root ${root} --provider=test --keep-data --yes\``,
    "`lando global:destroy --provider=test --yes`",
    "`lando scratch:destroy <scratch-id> --keep-volumes --yes`",
  ]);
  expect((failure as { readonly details?: unknown }).details).toMatchObject({
    reason: "foreign-engine",
    endpoint: engineEndpointDisplay(engineA.endpoint),
    currentEndpoint: engineEndpointDisplay(engineB.endpoint),
  });
  expect(calls).toEqual([]);
});

test.each([
  { current: undefined, canForget: false },
  { current: engineB, canForget: false },
  {
    current: { ...engineB, fingerprint: `podman-storage-v1:${engineB.fingerprint}` },
    canForget: true,
  },
])(
  "cleanup only suggests forgetting a Podman claim after proving a different marker ($canForget)",
  async ({ current, canForget }) => {
    const recorded = { ...engineA, fingerprint: `podman-storage-v1:${engineA.fingerprint}` };
    const { storeFor } = await fixture(recorded);
    const calls: EngineHttpRequest[] = [];
    const failure = await Effect.runPromise(
      Effect.flip(cleanupWith(storeFor(current, "exact"), calls)(root, { volumes: true })),
    );

    expect(failure.remediation.includes("`lando ")).toBe(canForget);
    if (!canForget) expect(failure.remediation).toContain(recorded.endpoint);
    expect(calls).toEqual([]);
  },
);

test("cleanup acts on the connected engine and reports another engine's holdings as skipped", async () => {
  const { storeFor } = await fixture();
  await Effect.runPromise(storeFor(engineB).prepare(plan("app")));
  const calls: EngineHttpRequest[] = [];
  const result = await Effect.runPromise(cleanupWith(storeFor(engineB), calls)(root, { volumes: true }));
  expect(result.servicesRemoved).toEqual([ServiceName.make("web")]);
  const skipped = result.skipped ?? [];
  expect(skipped.map((entry) => entry.resource).sort()).toEqual(["lando-app", "lando-app--web"]);
  for (const entry of skipped) {
    expect(entry.reason).toContain(engineEndpointDisplay(engineA.endpoint));
    expect(entry.reason).toContain(engineEndpointDisplay(engineB.endpoint));
    expect(entry.remediation).toContain(`\`lando destroy --provider=test --keep-data --yes\` from ${root}`);
    expect(entry.remediation).toContain(`\`lando destroy --root ${root} --provider=test --keep-data --yes\``);
  }
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
});

test("cleanup without engine identity removes unattributed resources", async () => {
  const { storeFor } = await fixture();
  const calls: EngineHttpRequest[] = [];
  await Effect.runPromise(storeFor(undefined).prepare(plan("app")));
  const result = await Effect.runPromise(cleanupWith(storeFor(undefined), calls)(root, { volumes: true }));
  expect(result.servicesRemoved).toEqual([ServiceName.make("web")]);
  expect(result.skipped ?? []).toEqual([]);
});

test.each([
  { appIds: ["app", "adopted"], skipped: ["lando-adopted--web", "lando-app", "lando-app--web"] },
  { appIds: ["app", "previous"], skipped: ["lando-app", "lando-app--web"] },
] as const)("mixed cleanup deduplicates foreign holdings ($appIds)", async ({ appIds, skipped }) => {
  const { storeFor } = await fixture();
  const foreign = storeFor(engineA);
  const dataRoot = AbsolutePath.make("/data");
  await Effect.runPromise(
    foreign.recordAdoption(
      root,
      {
        dataRoot,
        previousAppId: AppId.make("previous"),
        receipts: [
          { appId: AppId.make("adopted"), nativeName: "lando-adopted--web" },
          { appId: AppId.make("app"), nativeName: "lando-app--web" },
        ].map((receipt) => ({
          ...receipt,
          kind: "container" as const,
          nativeId: `old-${receipt.nativeName}`,
          appRoot: root,
          dataRoot,
          providerId,
        })),
      },
      [],
    ),
  );
  const currentMarker = { ...engineB, fingerprint: `podman-storage-v1:${engineB.fingerprint}` };
  const current = storeFor(currentMarker, "exact");
  await Effect.runPromise(current.prepare(plan("app")));
  const prior = await Effect.runPromise(current.loadForeign(root));
  const calls: EngineHttpRequest[] = [];

  const result = await Effect.runPromise(
    cleanupWith(current, calls)(root, { volumes: false, appIds: appIds.map((id) => AppId.make(id)) }),
  );

  expect(result.servicesRemoved).toEqual([ServiceName.make("web")]);
  expect(result.skipped?.map(({ resource }) => resource).sort()).toEqual([...skipped]);
  expect(calls.filter(({ path }) => path.includes("adopted"))).toEqual([]);
  expect(await Effect.runPromise(current.loadForeign(root))).toEqual(prior);
});

test("each provider's refusal names only a root its own records hold", async () => {
  const ownership = [
    { providerId: "docker", roots: ["/apps/docker-app"] },
    { providerId: "podman", roots: ["/apps/podman-app"] },
  ];
  const remediations: string[] = [];
  for (const entry of ownership) {
    const appRoot = AbsolutePath.make(entry.roots[0] ?? "");
    const provider = ProviderId.make(entry.providerId);
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const state = makeTestStateStore();
    const storeFor = (engine: EngineIdentity | undefined) =>
      makeResourceOwnershipStore(
        entry.providerId,
        makePluginStateStore(state.service, AbsolutePath.make("/data"), access),
        engine,
      );
    const store = storeFor(engineA);
    await Effect.runPromise(store.prepare(plan("app", appRoot, provider)));
    const failure = await Effect.runPromise(
      Effect.flip(
        makeOwnedResourcesCleanup({
          ctx: { providerId: entry.providerId, remediation: "Retry cleanup.", env: {} },
          store: storeFor(engineB),
          api: { request: () => Effect.die("a foreign-only root is refused before any request") },
        })(appRoot, { volumes: true }),
      ),
    );
    remediations.push((failure as { readonly remediation: string }).remediation);
  }
  for (const text of remediations) assertDestroyCommandsPairProviders(text, ownership);
});
