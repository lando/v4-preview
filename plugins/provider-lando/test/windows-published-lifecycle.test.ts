import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpResponse, PodmanApiClient } from "@lando/container-runtime/engine-api";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { persistAppliedPlan, makeRuntimeProvider as rawRuntimeProvider } from "@lando/provider-lando";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { loadPublishedContainerReceipt, savePublishedContainerReceipt } from "../src/windows-nft-receipt.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { makeRuntimeProvider, podmanMarkerResponse } from "./provider-fixture.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const providerId = ProviderId.make("lando");
const serviceName = ServiceName.make("traefik");
const makePlan = (id: string): AppPlan => {
  const appId = AppId.make(id);
  const service: ServicePlan = makeServicePlanFixture({
    name: serviceName,
    type: "proxy",
    provider: providerId,
    artifact: { kind: "ref", ref: "nginx:alpine" },
  });
  return makeExecutableAppPlanFixture({
    id: appId,
    name: id,
    slug: id,
    root: AbsolutePath.make(`/tmp/${id}`),
    provider: providerId,
    services: { [serviceName]: service },
  });
};

describe("managed Windows published lifecycle", () => {
  test("fails closed before a global transition without private state but preserves other hosts and apps", async () => {
    const calls: string[] = [];
    const api: PodmanApiClient = {
      info: Effect.succeed({}),
      ping: Effect.void,
      request: (request) => {
        if (request.method === "GET" && request.path === "/volumes/lando-storage-identity-v1")
          return Effect.succeed(podmanMarkerResponse());
        calls.push(`${request.method} ${request.path}`);
        return Effect.succeed({ status: 204, body: "" });
      },
    };
    const options = {
      podmanApi: api,
      sanitizeAppliedPlan: appliedPlanRecord,
    };
    const windows = await Effect.runPromise(
      rawRuntimeProvider({
        ...options,
        platform: "win32",
        providerSocketPath: "\\\\.\\pipe\\podman-lando",
        podmanMachine: {
          inspect: Effect.succeed("running"),
          createdAt: Effect.succeed("created"),
          create: Effect.void,
          start: Effect.void,
          stop: Effect.void,
          upgrade: Effect.void,
          teardown: Effect.void,
          matchingPublishPorts: (ports) => Effect.succeed(ports),
        },
      }),
    );
    calls.length = 0;
    const global = makePlan("global");
    const blocked = await Effect.runPromise(
      Effect.result(windows.restart({ app: global.id, service: serviceName, plan: global })),
    );
    expect(blocked._tag).toBe("Failure");
    if (blocked._tag === "Failure") {
      expect(blocked.failure._tag).toBe("ProviderUnavailableError");
    }
    expect(calls).toEqual([]);

    const observedRemoval = await Effect.runPromise(
      Effect.result(
        windows.bringDownObserved(
          {
            app: global.id,
            service: serviceName,
            providerId,
            status: "running",
            containerId: "exact-global-id",
            publications: { status: "unknown" },
          },
          "remove",
        ),
      ),
    );
    expect(observedRemoval._tag).toBe("Failure");
    if (windows.matchingPublishPorts === undefined) throw new Error("missing port matcher");
    const matching = await Effect.runPromise(
      Effect.result(windows.matchingPublishPorts("exact-global-id", [38080])),
    );
    expect(matching._tag).toBe("Failure");
    const destroyed = await Effect.runPromise(
      Effect.result(
        windows.bringDown({ app: global.id, plan: global }, { containers: "remove", volumes: false }),
      ),
    );
    expect(destroyed._tag).toBe("Failure");
    expect(calls).toEqual([]);

    const other = makePlan("other");
    await Effect.runPromise(windows.restart({ app: other.id, service: serviceName, plan: other }));
    expect(calls).toContain("POST /containers/lando-other--traefik/restart");

    const linux = await Effect.runPromise(
      makeRuntimeProvider({ ...options, platform: "linux", providerSocketPath: "/tmp/podman.sock" }),
    );
    await Effect.runPromise(linux.restart({ app: global.id, service: serviceName, plan: global }));
    expect(calls).toContain("POST /containers/lando-global--traefik/restart");
  });

  for (const action of ["quiesce", "destroy"] as const) {
    test(`uses the latest global receipt when ${action} waits for an in-flight apply`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "lando-published-stale-plan-"));
      const lockHeld = deferred();
      const releaseLock = deferred();
      const teardownWaiting = deferred();
      const calls: string[] = [];
      let removed = false;
      const baseState = makePluginStateStore(
        makeTestStateStore().service,
        AbsolutePath.make(directory),
        ownerOnlyFileAccess,
      );
      const stateStore: PluginStateStore = {
        ...baseState,
        withLock: (key, body, options) => {
          if (key === "windows-published-lifecycle") teardownWaiting.resolve();
          return baseState.withLock(key, body, options);
        },
      };
      const api: PodmanApiClient = {
        info: Effect.succeed({}),
        ping: Effect.void,
        request: (request) => {
          if (request.method === "GET" && request.path === "/volumes/lando-storage-identity-v1")
            return Effect.succeed(podmanMarkerResponse());
          calls.push(`${request.method} ${request.path}`);
          if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
            return Effect.succeed({
              status: 200,
              body: JSON.stringify(
                Object.values(removed ? {} : newer.services).map((service) => {
                  const name = landoServiceContainerName(newer.slug, service.name);
                  return {
                    Id: `${name}-id`,
                    Names: [`/${name}`],
                    State: "running",
                    Labels: {
                      "dev.lando.app": newer.id,
                      "dev.lando.app-root": newer.root,
                      "dev.lando.service": service.name,
                    },
                  };
                }),
              ),
            });
          }
          if (request.method === "GET" && request.path.startsWith("/containers/")) {
            const reference = decodeURIComponent(
              request.path.slice("/containers/".length).split("/")[0] ?? "",
            );
            const service = Object.values(newer.services).find((service) => {
              const name = landoServiceContainerName(newer.slug, service.name);
              return reference === name || reference === `${name}-id`;
            });
            if (calls.includes(`DELETE /containers/${reference}?force=true&v=true`))
              return Effect.succeed({ status: 404, body: "{}" });
            if (reference === "a-replacement-container") return Effect.succeed({ status: 200, body: "{}" });
            return Effect.succeed(
              service === undefined || removed
                ? { status: 404, body: "{}" }
                : {
                    status: 200,
                    body: JSON.stringify({
                      Id: `${landoServiceContainerName(newer.slug, service.name)}-id`,
                      Config: {
                        Labels: {
                          "dev.lando.app": newer.id,
                          "dev.lando.app-root": newer.root,
                          "dev.lando.service": service.name,
                        },
                      },
                    }),
                  },
            );
          }
          if (request.method === "GET" && request.path.startsWith("/networks/")) {
            return Effect.succeed({ status: 404, body: "{}" });
          }
          return Effect.succeed({ status: 204, body: "" });
        },
      };
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "win32",
          providerSocketPath: "\\\\.\\pipe\\podman-lando",
          podmanApi: api,
          podmanMachine: {
            inspect: Effect.succeed("running"),
            createdAt: Effect.succeed("created"),
            create: Effect.void,
            start: Effect.void,
            stop: Effect.void,
            upgrade: Effect.void,
            teardown: Effect.void,
            matchingPublishPorts: (ports) => Effect.succeed(ports),
            publishedRuleSnapshot: Effect.succeed({ kernelBootId: "boot", nftJson: '{"nftables":[]}' }),
            hostPortOwners: () => Effect.succeed(new Map()),
            deletePublishedRule: () => Effect.void,
          },
          appliedPlanState: stateStore,
          sanitizeAppliedPlan: (plan) => plan,
        }),
      );
      const stale = makePlan("global");
      const extraName = ServiceName.make("metrics");
      const baseService = stale.services[serviceName];
      if (baseService === undefined) throw new Error("missing global service fixture");
      const newer: AppPlan = makeAppPlanFixture({
        ...stale,
        services: {
          ...stale.services,
          [extraName]: makeServicePlanFixture({ ...baseService, name: extraName }),
        },
        primaryService: stale.primaryService,
      });
      const engineIdentity = provider.engineIdentity;
      if (engineIdentity === undefined) throw new Error("missing placement for seeded applied plans");
      const persistPlaced = (plan: AppPlan) =>
        Effect.runPromise(persistAppliedPlan(stateStore, appliedPlanRecord({ ...plan, engineIdentity })));
      await persistPlaced(stale);
      const portReceipt = (service: string) =>
        Effect.runPromise(loadPublishedContainerReceipt(stateStore, "global", service));
      const savePortReceipt = (service: string, containerId: string) =>
        Effect.runPromise(
          savePublishedContainerReceipt(stateStore, {
            machineCreated: "created",
            kernelBootId: "boot",
            networkId: "3a".repeat(32),
            networkName: "lando-vm-generation",
            subnet: "10.89.3.0/24",
            containerId,
            appId: "global",
            serviceId: service,
            containerAddress: "10.89.3.8",
            rules: [],
          }),
        );
      await savePortReceipt(serviceName, "lando-global--traefik-id");
      await savePortReceipt(extraName, "a-replacement-container");
      calls.length = 0;
      const hold = Effect.runPromise(
        baseState.withLock(
          "windows-published-lifecycle",
          Effect.promise(async () => {
            lockHeld.resolve();
            await releaseLock.promise;
          }),
        ),
      );
      try {
        await lockHeld.promise;
        const quiesce = provider.quiesceForFileSync;
        if (quiesce === undefined) throw new Error("missing global quiesce operation");
        const teardown =
          action === "quiesce"
            ? Effect.runPromise(quiesce({ app: stale.id, plan: stale }))
            : Effect.runPromise(
                provider.bringDown({ app: stale.id, plan: stale }, { containers: "remove", volumes: false }),
              );
        await teardownWaiting.promise;
        expect(calls).toEqual([]);
        await persistPlaced(newer);
        releaseLock.resolve();
        const receipt = await teardown;
        expect(receipt.shutdownObservations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ service: "metrics", containerId: "lando-global--metrics-id" }),
          ]),
        );
        expect(calls).toContain("POST /containers/lando-global--metrics-id/stop");
        // Destroy drops the port receipt of a container it removed, never one naming another container.
        if (action === "destroy") expect(await portReceipt(serviceName)).toBeUndefined();
        expect(await portReceipt(extraName)).toMatchObject({ containerId: "a-replacement-container" });
        if (action === "quiesce") return;
        // A retry that finds the containers already gone drops the receipts an earlier attempt left.
        removed = true;
        await persistPlaced(newer);
        await savePortReceipt(serviceName, "lando-global--traefik-id");
        const retried = await Effect.runPromise(
          provider.bringDown({ app: stale.id, plan: newer }, { containers: "remove", volumes: false }),
        );
        expect(retried).toMatchObject({
          containers: expect.arrayContaining([
            expect.objectContaining({ service: serviceName, action: "absent" }),
            expect.objectContaining({ service: extraName, action: "absent" }),
          ]),
        });
        expect(await portReceipt(serviceName)).toBeUndefined();
        expect(await portReceipt(extraName)).toMatchObject({ containerId: "a-replacement-container" });
      } finally {
        releaseLock.resolve();
        await hold;
        await rm(directory, { recursive: true, force: true });
      }
    }, 10_000);
  }

  test("serializes direct global apply and router restart while unrelated apps proceed", async () => {
    const enteredGlobalStart = deferred();
    const releaseGlobalStart = deferred();
    const restartRequestedLock = deferred();
    const matchingRequestedLock = deferred();
    const calls: string[] = [];
    const lockCalls: Array<{ key: string; wait: string | undefined }> = [];
    const existing = new Set<string>();
    const running = new Set<string>();
    const api: PodmanApiClient = {
      info: Effect.succeed({}),
      ping: Effect.void,
      request: (request) =>
        Effect.gen(function* (): Effect.fn.Return<EngineHttpResponse> {
          const path = request.path;
          if (request.method === "GET" && path === "/volumes/lando-storage-identity-v1")
            return podmanMarkerResponse();
          const container = path.match(/^\/containers\/([^/?]+)(?:\/([^?]+))?/u);
          const name = container === null ? "" : decodeURIComponent(container[1] ?? "");
          const action = container?.[2];
          calls.push(`${request.method} ${path}`);
          if (request.method === "GET" && path.includes("/images/") && path.endsWith("/json"))
            return {
              status: 200,
              body: JSON.stringify({ Os: "linux", Architecture: "amd64", RepoDigests: ["img@sha256:test"] }),
            };
          if (request.method === "GET" && path.startsWith("/networks/")) return { status: 404, body: "" };
          if (
            request.method === "POST" &&
            (path === "/networks/create" || path === "/libpod/networks/create")
          )
            return { status: 201, body: "{}" };
          if (request.method === "DELETE" && path.startsWith("/networks/")) return { status: 204, body: "" };
          if (request.method === "GET" && path === "/containers/router-id/json")
            return {
              status: 200,
              body: JSON.stringify({
                Id: "router-id",
                NetworkSettings: { Networks: { managed: { IPAddress: "10.89.1.2" } } },
              }),
            };
          if (request.method === "GET" && action === "json")
            return existing.has(name)
              ? {
                  status: 200,
                  body: JSON.stringify({
                    Id: name,
                    State: { Running: running.has(name), Status: running.has(name) ? "running" : "created" },
                    Mounts: [],
                    HostConfig: { PortBindings: {} },
                    NetworkSettings: { Networks: {} },
                  }),
                }
              : { status: 404, body: "{}" };
          if (request.method === "POST" && path.startsWith("/containers/create")) {
            const createdName = new URL(`http://localhost${path}`).searchParams.get("name") ?? "";
            existing.add(createdName);
            return { status: 201, body: "{}" };
          }
          if (request.method === "POST" && action === "start") {
            if (name === "lando-global--traefik") {
              enteredGlobalStart.resolve();
              yield* Effect.promise(() => releaseGlobalStart.promise);
            }
            running.add(name);
            return { status: 204, body: "" };
          }
          if (request.method === "POST" && action === "restart") {
            running.add(name);
            return { status: 204, body: "" };
          }
          if (request.method === "POST" && action === "stop") {
            running.delete(name);
            return { status: 204, body: "" };
          }
          if (request.method === "DELETE" && path.startsWith("/containers/")) {
            existing.delete(name);
            running.delete(name);
            return { status: 204, body: "" };
          }
          if (request.method === "GET" && path.startsWith("/containers/json?")) {
            return { status: 200, body: "[]" };
          }
          return { status: 500, body: `unexpected ${request.method} ${path}` };
        }),
    };
    const baseState = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/windows-published-lifecycle"),
      ownerOnlyFileAccess,
    );
    const stateStore: PluginStateStore = {
      ...baseState,
      withLock: (key, body, options) => {
        lockCalls.push({ key, wait: options?.wait });
        const lifecycleLocks = lockCalls.filter((call) => call.key === "windows-published-lifecycle").length;
        if (lifecycleLocks === 2) restartRequestedLock.resolve();
        if (lifecycleLocks === 3) matchingRequestedLock.resolve();
        return baseState.withLock(key, body, options);
      },
    };
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "win32",
        providerSocketPath: "\\\\.\\pipe\\podman-lando",
        podmanApi: api,
        podmanMachine: {
          inspect: Effect.succeed("running"),
          createdAt: Effect.succeed("created"),
          create: Effect.void,
          start: Effect.void,
          stop: Effect.void,
          upgrade: Effect.void,
          teardown: Effect.void,
          matchingPublishPorts: (ports) => Effect.succeed(ports),
        },
        appliedPlanState: stateStore,
        sanitizeAppliedPlan: (plan) => plan,
      }),
    );
    const global = makePlan("global");
    const other = makePlan("other");
    const apply = Effect.runPromise(Effect.scoped(provider.apply(global, { reconcile: true })));
    await enteredGlobalStart.promise;
    const restart = Effect.runPromise(
      provider.restart({ app: global.id, service: serviceName, plan: global }),
    );
    if (provider.matchingPublishPorts === undefined) throw new Error("missing port matcher");
    const matching = Effect.runPromise(provider.matchingPublishPorts("router-id", [38080]));
    try {
      await restartRequestedLock.promise;
      await matchingRequestedLock.promise;
      expect(calls.some((call) => call.endsWith("/containers/lando-global--traefik/restart"))).toBe(false);
      expect(calls.some((call) => call === "GET /containers/router-id/json")).toBe(false);
      const otherResult = await Effect.runPromise(Effect.scoped(provider.apply(other, { reconcile: true })));
      // The Windows physical-plan path reports the same container outcome as any other apply.
      expect(otherResult.services).toEqual({ traefik: { action: "created" } });
      expect(running.has("lando-other--traefik")).toBe(true);
      expect(lockCalls.filter((call) => call.key === "windows-published-lifecycle")).toHaveLength(3);
    } finally {
      releaseGlobalStart.resolve();
    }
    await apply;
    await restart;
    expect(await matching).toEqual([38080]);
    expect(
      calls.filter((call) => call.includes("lando-global--traefik") && call.endsWith("/restart")),
    ).toHaveLength(1);
    expect(lockCalls.filter((call) => call.key === "windows-published-lifecycle")).toEqual([
      { key: "windows-published-lifecycle", wait: "operation" },
      { key: "windows-published-lifecycle", wait: "operation" },
      { key: "windows-published-lifecycle", wait: "operation" },
    ]);
  }, 10_000);
});
