import { assembleContainerRuntimeProvider } from "@lando/container-runtime/container-provider";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { makeResourceOwnershipStore, noPlanErrorFactory } from "@lando/container-runtime/provider-assembly";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { type AbsolutePath, type AppliedAppPlan, ServiceName, planAppIdentity } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { podmanStorage } from "../support/podman-storage.ts";

export const seedMixedDestroyInventory = async (input: {
  readonly plan: AppliedAppPlan;
  readonly state: PluginStateStore;
  readonly dataRoot: AbsolutePath;
  readonly provider: RuntimeProviderShape;
  readonly readPlan: () => AppliedAppPlan | undefined;
  readonly removePlan: () => void;
}) => {
  const { plan, state, dataRoot } = input;
  const providerId = plan.provider;
  const endpoint = "unix:///current.sock";
  const current = podmanStorage(endpoint);
  const foreign = podmanStorage(endpoint, true);
  const store = makeResourceOwnershipStore(providerId, state);
  const names = [current, foreign].map(({ identity }) => identity.fingerprint);
  const native = new Set(names);
  let live = current;
  let refuseRemoval = false;
  const name = `lando-${plan.id}--web`;
  const service = ServiceName.make("web");
  const inventoryPlan = {
    ...plan,
    identity: { ...planAppIdentity(plan), dataRoot },
    services: { [service]: makeServicePlanFixture({ name: service, provider: providerId }) },
  };
  for (const { identity } of [current, foreign]) {
    await Effect.runPromise(
      makeResourceOwnershipStore(providerId, state, identity, {}).prepare(inventoryPlan),
    );
  }
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        if (method === "GET" && path === live.path) return live.response;
        if (method === "GET" && (path.startsWith("/containers/json?") || path === "/volumes"))
          return { status: 200, body: "[]" };
        if (method === "GET" && path === `/containers/${name}/json` && native.has(live.identity.fingerprint))
          return {
            status: 200,
            body: JSON.stringify({
              Id: name,
              Name: name,
              Config: {
                Labels: {
                  "dev.lando.app": plan.id,
                  "dev.lando.app-root": plan.root,
                  "dev.lando.data-root": dataRoot,
                  "dev.lando.provider": providerId,
                  "dev.lando.service": service,
                  "dev.lando.scratch": "TRUE",
                  "dev.lando.scratch-id": plan.id,
                },
              },
            }),
          };
        if (
          method === "DELETE" &&
          path === `/containers/${name}?force=true&v=true` &&
          native.has(live.identity.fingerprint)
        ) {
          if (refuseRemoval) {
            refuseRemoval = false;
            return { status: 500, body: "" };
          }
          native.delete(live.identity.fingerprint);
          return { status: 204, body: "" };
        }
        return { status: 404, body: "" };
      }),
  };
  const ctx = { providerId, env: {}, remediation: "Reconnect the scratch store." };
  const marker = makePodmanStorageIdentity(api, endpoint, ctx);
  const { operations } = assembleContainerRuntimeProvider({
    providerId,
    providerName: "scratch fixture",
    platform: "linux",
    ctx,
    api,
    userDataRoot: dataRoot,
    podmanStorage: marker,
    engineIdentity: current.identity,
    capabilities: input.provider.capabilities,
    dialect: { pull: libpodPullDialect, wait: libpodWaitDialect, volumeCreationLabels: () => ({}) },
    appliedState: {
      store: state,
      load: () => Effect.sync(input.readPlan),
      persist: () => Effect.die("destroy cannot apply"),
      remove: () => Effect.sync(input.removePlan),
      noPlanError: noPlanErrorFactory({ ...ctx, implementer: "scratch fixture" }),
    },
  });
  const forget = (
    root: AbsolutePath,
    appIds: readonly AppliedAppPlan["id"][],
    identity: AppliedAppPlan["engineIdentity"],
  ) =>
    makeResourceOwnershipStore(providerId, state, identity, {}).forgetUnverifiedStorageRecords(root, appIds);
  return {
    current,
    foreign,
    store,
    native,
    operations,
    marker,
    forget,
    replaceStorage: () => {
      live = foreign;
    },
    failNextRemoval: () => {
      refuseRemoval = true;
    },
  };
};
