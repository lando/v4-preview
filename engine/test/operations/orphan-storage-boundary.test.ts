import { expect, test } from "bun:test";
import { assembleContainerRuntimeProvider } from "@lando/container-runtime/container-provider";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { makeResourceOwnershipStore, noPlanErrorFactory } from "@lando/container-runtime/provider-assembly";
import { noVolumesRemoved, planAppIdentity } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Layer } from "effect";
import { tearDownOrphans } from "../../src/operations/orphan-teardown.ts";
import { prepareOwnedResourceTeardown } from "../../src/operations/owned-resource-teardown.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

test.each(["steady", "reselection", "native inspect", "second pass"] as const)(
  "orphan removal acts only on the classified Podman store (%s)",
  async (switchAt) => {
    const endpoint = "unix:///run/fixture.sock";
    const original = podmanStorage(endpoint);
    const replacement = podmanStorage(endpoint, true);
    const nativeName = "orphan-data";
    const generation = "613ccf15-19d0-4c79-b393-bde94d884a75";
    const surviving = new Set([original.identity.fingerprint, replacement.identity.fingerprint]);
    let live = original;
    const api: EngineHttpApi = {
      request: ({ method, path }) =>
        Effect.sync(() => {
          if (method === "GET" && path === live.path) return live.response;
          if (path !== `/volumes/${nativeName}`) return { status: 404, body: "" };
          if (method === "GET" && surviving.has(live.identity.fingerprint)) {
            const response = {
              status: 200,
              body: JSON.stringify({ Name: nativeName, Labels: { [VOLUME_INSTANCE_LABEL]: generation } }),
            };
            if (switchAt === "native inspect") live = replacement;
            return response;
          }
          if (method === "DELETE" && surviving.delete(live.identity.fingerprint))
            return { status: 204, body: "" };
          return { status: 404, body: "" };
        }),
    };
    const base = await Effect.runPromise(makeHarness({}).selectProvider());
    const state = makeTestStateStore();
    const pluginState = makePluginStateStore(state.service, plan.root, {
      enforce: async () => undefined,
      verify: async () => undefined,
    });
    const store = makeResourceOwnershipStore(plan.provider, pluginState, original.identity);
    const inventoryPlan = {
      ...plan,
      services: {},
      stores: [{ name: "data", scope: "app", kind: "data" } as const],
    };
    await Effect.runPromise(store.prepare(inventoryPlan));
    if (switchAt === "second pass")
      await Effect.runPromise(
        makeResourceOwnershipStore(plan.provider, pluginState, replacement.identity).prepare(inventoryPlan),
      );
    const ctx = { providerId: plan.provider, env: {}, remediation: "Reconnect to the original store." };
    const marker = makePodmanStorageIdentity(api, endpoint, ctx);
    const providerFor = (engineIdentity: typeof original.identity) => ({
      ...base,
      engineIdentity,
      readEngineIdentity: marker.read().pipe(Effect.catch(() => Effect.succeed(undefined))),
      removeVolume: assembleContainerRuntimeProvider({
        providerId: plan.provider,
        providerName: "fixture Podman",
        platform: "linux",
        ctx,
        api,
        podmanStorage: marker,
        engineIdentity,
        capabilities: base.capabilities,
        dialect: { pull: libpodPullDialect, wait: libpodWaitDialect, volumeCreationLabels: () => ({}) },
        appliedState: {
          store: pluginState,
          load: () => Effect.succeed(undefined),
          persist: () => Effect.die("orphan teardown must not persist an applied plan"),
          remove: () => Effect.die("orphan teardown must not remove an applied plan"),
          noPlanError: noPlanErrorFactory({ ...ctx, implementer: "fixture Podman" }),
        },
      }).operations.removeVolume,
      cleanupOwnedResources: () =>
        Effect.succeed({ servicesRemoved: [], networksRemoved: 0, volumesRemoved: noVolumesRemoved }),
    });
    const ownership = {
      providerId: plan.provider,
      appRoot: plan.root,
      ownerKey: planAppIdentity(plan).ownerKey,
      appIds: [plan.id],
    };
    const groups = [
      {
        providerId: plan.provider,
        appId: plan.id,
        services: [],
        volumes: [
          {
            ref: { app: plan.id, store: nativeName, scope: "app" as const },
            identity: {
              nativeName,
              generation,
              coordinationKey: JSON.stringify([endpoint, nativeName]),
              ownerRoot: plan.root,
              origin: "created" as const,
            },
          },
        ],
      },
    ];
    const harness = makeHarness({
      stateStore: state,
      resolveTeardownEvidence: () =>
        Effect.sync(() => {
          if (switchAt === "second pass") live = replacement;
          return { kind: "orphans", ownership: [ownership], groups } as const;
        }),
      selectProvider: (target) =>
        Effect.sync(() => {
          if (switchAt === "reselection" && typeof target === "object") live = replacement;
          return providerFor(live.identity);
        }),
    });
    const records = Layer.succeed(EngineRecords, {
      groups: (_provider, root) => store.load(root).pipe(Effect.map((inventory) => inventory?.groups)),
      forget: () => Effect.die("plain teardown must not forget claims"),
      observe: Effect.die("not used"),
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const options = { volumes: switchAt !== "second pass", purgeCaches: false };
        const prepared =
          switchAt === "steady"
            ? undefined
            : yield* prepareOwnedResourceTeardown([ownership], plan.root, options);
        return yield* tearDownOrphans({
          root: plan.root,
          groups,
          options,
          ...(prepared === undefined
            ? {}
            : {
                ...(switchAt === "second pass" ? {} : { ownedCleanup: prepared.cleanup }),
                disposition: prepared,
              }),
        });
      }).pipe(Effect.provide(Layer.merge(harness.layer, records)), Effect.result),
    );

    expect([...surviving]).toEqual(
      switchAt === "steady"
        ? [replacement.identity.fingerprint]
        : [original.identity.fingerprint, replacement.identity.fingerprint],
    );
    if (switchAt === "steady")
      expect(result).toMatchObject({ _tag: "Success", success: { volumesRemoved: { data: 1, cache: 0 } } });
    else expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
  },
);
