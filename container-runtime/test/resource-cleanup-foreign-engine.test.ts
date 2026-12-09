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
import { assertDestroyCommandsPairProviders } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Effect } from "effect";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { makeOwnedResourcesCleanup } from "../src/resource-cleanup.ts";
import { makeResourceOwnershipStore } from "../src/resource-ownership.ts";

const root = AbsolutePath.make("/apps/foreign");
const providerId = ProviderId.make("test");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
  source: "test",
  runtime: 4 as const,
};
const engineA: EngineIdentity = { fingerprint: "a".repeat(64), endpoint: "unix:///a.sock" };
const engineB: EngineIdentity = { fingerprint: "b".repeat(64), endpoint: "unix:///b.sock" };

const plan = (id: string, appRoot: AbsolutePath = root, provider: ProviderId = providerId): AppPlan => ({
  id: AppId.make(id),
  name: id,
  slug: id,
  root: appRoot,
  identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
  provider,
  services: {
    [ServiceName.make("web")]: {
      name: ServiceName.make("web"),
      type: "compose",
      provider,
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
  stores: [],
  routes: [],
  fileSync: [],
  metadata,
  extensions: {},
});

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
  await Effect.runPromise(storeFor(engineA).prepare(plan("app")));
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
  // The named command works whatever kind owns the root, because no owner kind reaches this layer.
  // No owner kind reaches this layer and `--root` refuses an existing folder, so both forms appear.
  expect((failure as { readonly remediation: string }).remediation).toContain(
    `\`lando destroy --provider=test --yes\` from ${root}`,
  );
  expect((failure as { readonly remediation: string }).remediation).toContain(
    `\`lando destroy --root ${root} --provider=test --yes\``,
  );
  expect((failure as { readonly details?: unknown }).details).toMatchObject({
    reason: "foreign-engine",
    endpoint: engineEndpointDisplay(engineA.endpoint),
    currentEndpoint: engineEndpointDisplay(engineB.endpoint),
  });
  expect(calls).toEqual([]);
});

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
    expect(entry.remediation).toContain(`\`lando destroy --provider=test --yes\` from ${root}`);
    expect(entry.remediation).toContain(`\`lando destroy --root ${root} --provider=test --yes\``);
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
