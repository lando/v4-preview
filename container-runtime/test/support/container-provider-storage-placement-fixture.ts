import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, type AppliedAppPlan, type EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Schema } from "effect";
import { makeAppliedPlanStore } from "../../src/applied-state.ts";
import { buildProviderCapabilities } from "../../src/capabilities.ts";
import {
  type ContainerProviderLifecycleHooks,
  assembleContainerRuntimeProvider,
} from "../../src/container-provider.ts";
import { libpodPullDialect, libpodWaitDialect } from "../../src/dialect.ts";
import type { EngineHttpApi } from "../../src/engine-api.ts";
import { networkOwnershipLabels } from "../../src/native-ownership.ts";
import { podmanVolumeCreationLabels } from "../../src/podman/bring-up.ts";
import { makePodmanStorageIdentity } from "../../src/podman/storage-identity.ts";
import { noPlanErrorFactory } from "../../src/provider-assembly.ts";
import { makeResourceOwnershipStore } from "../../src/resource-ownership.ts";

export const providerId = ProviderId.make("podman");
export const markerName = "lando-storage-identity-v1";
export const endpoint = "unix:///fixture.sock";
export const firstUuid = "2d80609e-9ae7-4860-98db-b1b54f2336ed";
export const otherUuid = "a1fed325-f01b-4950-94f8-ea436254125f";
const ctx = { providerId, remediation: "Reconnect the engine.", env: {} };
const marker = (uuid: string) =>
  JSON.stringify({
    Name: markerName,
    Driver: "local",
    Options: null,
    Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": uuid },
  });
export const plan = makeAppPlanFixture({ provider: providerId, services: {} });
const proposedMarker = Schema.Struct({
  Labels: Schema.Struct({ "dev.lando.storage-identity": Schema.String }),
});

export const fixture = (initialUuid: string | undefined, initialImage = false, stateRoot?: AbsolutePath) => {
  let uuid = initialUuid;
  let hasImage = initialImage;
  let applied: AppliedAppPlan | undefined;
  let switchAtNetworkInspect = false;
  let runtimeRunning = true;
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const memory = makeTestStateStore().service;
  const stateStore =
    stateRoot === undefined
      ? {
          ...makePluginStateStore(memory, AbsolutePath.make("/fixture-state"), access),
          withLock: memory.withLock,
        }
      : makePluginStateStore(makeStateStore({ privateFileAccess: access }), stateRoot, access);
  const inventoryFor = (engine?: EngineIdentity) =>
    makeResourceOwnershipStore(providerId, stateStore, engine, {});
  const plans = makeAppliedPlanStore({ providerId: "podman", layout: "per-app" });
  const networks = new Map<string, Readonly<Record<string, string>>>();
  const requests: string[] = [];
  const writes: string[] = [];
  const api = {
    request: ({ method, path, body }) =>
      Effect.sync(() => {
        requests.push(`${method} ${path}`);
        if (method === "GET" && path === `/volumes/${markerName}`)
          return uuid === undefined ? { status: 404, body: "" } : { status: 200, body: marker(uuid) };
        if (method !== "GET") writes.push(path);
        if (method === "POST" && path.startsWith("/libpod/images/pull?")) {
          hasImage = true;
          return { status: 200, body: "" };
        }
        if (method === "POST" && path.startsWith("/build?")) {
          hasImage = true;
          return { status: 500, body: JSON.stringify({ message: "fixture build failed after tagging" }) };
        }
        if (
          method === "GET" &&
          (path.startsWith("/images/") || path.startsWith("/libpod/images/")) &&
          hasImage
        )
          return { status: 200, body: JSON.stringify({ Id: "sha256:fixture" }) };
        if (method === "DELETE" && path.startsWith("/images/") && hasImage) {
          hasImage = false;
          return { status: 204, body: "" };
        }
        if (method === "POST" && path === "/volumes/create") {
          Schema.decodeUnknownSync(proposedMarker)(body);
          // Model a concurrent creator winning while our create is in flight.
          uuid = firstUuid;
          return { status: 409, body: "" };
        }
        if (method === "GET" && path.startsWith("/networks/") && switchAtNetworkInspect) {
          uuid = otherUuid;
          return {
            status: 200,
            body: JSON.stringify({
              Name: path.slice("/networks/".length),
              Id: "live-network",
              Labels: networkOwnershipLabels(plan),
            }),
          };
        }
        const network = path.slice("/networks/".length);
        if (path.startsWith("/networks/") && method === "GET" && networks.has(network))
          return {
            status: 200,
            body: JSON.stringify({ Name: network, Id: network, Labels: networks.get(network) }),
          };
        if (path.startsWith("/networks/") && method === "DELETE" && networks.delete(network))
          return { status: 204, body: "" };
        return path.startsWith("/containers/json") ? { status: 200, body: "[]" } : { status: 404, body: "" };
      }),
  } satisfies EngineHttpApi;
  const podmanStorage = makePodmanStorageIdentity(api, endpoint, ctx);
  const options = {
    providerId,
    providerName: "Podman",
    platform: "linux" as const,
    ctx,
    api,
    podmanStorage,
    capabilities: buildProviderCapabilities({
      bindMounts: true,
      bindMountPerformance: "native",
      serviceHealth: "none",
      tlsCertificates: "none",
      rootless: true,
      composeSpec: "none",
      providerExtensions: [],
    }),
    dialect: {
      pull: libpodPullDialect,
      wait: libpodWaitDialect,
      volumeCreationLabels: podmanVolumeCreationLabels,
    },
    appliedState: {
      store: stateStore,
      load: () => Effect.sync(() => applied),
      persist: (_store: typeof stateStore, next: AppliedAppPlan) =>
        Effect.sync(() => {
          applied = next;
        }),
      remove: () =>
        Effect.sync(() => {
          applied = undefined;
        }),
      noPlanError: noPlanErrorFactory({ ...ctx, implementer: "fixture Podman" }),
    },
  };
  return {
    assemble: (
      persisted = false,
      containerRequest?: EngineHttpApi["request"],
      lifecycle?: ContainerProviderLifecycleHooks,
    ) => {
      const client = {
        request: (input) =>
          Effect.suspend(() => {
            if (!runtimeRunning) {
              requests.push(`${input.method} ${input.path}`);
              return Effect.fail(
                new ProviderUnavailableError({
                  providerId,
                  operation: "engine.request",
                  message: "Runtime socket is not listening.",
                  remediation: "Launch the runtime.",
                }),
              );
            }
            return containerRequest !== undefined && input.path.startsWith("/containers/")
              ? containerRequest(input)
              : api.request(input);
          }),
      } satisfies EngineHttpApi;
      return assembleContainerRuntimeProvider({
        ...options,
        ...(lifecycle === undefined ? {} : { lifecycle }),
        api: client,
        podmanStorage: makePodmanStorageIdentity(client, endpoint, ctx),
        ...(persisted
          ? {
              appliedState: {
                ...options.appliedState,
                load: plans.loadAppliedPlanStrict,
                persist: plans.persistAppliedPlan,
                remove: plans.removeAppliedPlan,
              },
            }
          : {}),
      });
    },
    podmanStorage,
    persistPlan: (record: AppliedAppPlan) => plans.persistAppliedPlan(stateStore, record),
    seedPlan: (record: AppliedAppPlan) => {
      applied = record;
    },
    stopRuntime: () => {
      runtimeRunning = false;
    },
    startRuntime: Effect.sync(() => {
      runtimeRunning = true;
    }),
    inventoryFor,
    networks,
    requests,
    switchBeforeDelete: () => {
      switchAtNetworkInspect = true;
    },
    switchStore: () => {
      uuid = otherUuid;
    },
    writes,
  };
};
