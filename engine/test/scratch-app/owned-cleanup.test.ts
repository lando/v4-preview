import { expect, test } from "bun:test";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { nativeEngineProvider, switchableEngine } from "@lando/container-runtime/testing/seeded-engine";
import { GLOBAL_CACHE_OWNER } from "@lando/container-runtime/volume-ownership";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type DataStorePlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  RuntimeProviderRegistry,
  StateStore,
  type StateStoreShape,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import {
  type VolumePublicationBeginInput,
  readVolumePublication,
} from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { cleanupScratchOwnedState } from "../../src/scratch-app/owned-cleanup.ts";

const root = AbsolutePath.make("/data/scratch/scratch-cwd-111111/root");

test("cleanupScratchOwnedState retires only a proven-absent volume generation and skips keep-volumes", async () => {
  const stateStore = makeTestStateStore();
  const identity = {
    coordinationKey: JSON.stringify(["endpoint:test", "data"]),
    nativeName: "data",
    generation: "one",
    ownerRoot: root,
    origin: "created" as const,
  };
  const initialization = await Effect.runPromise(volumeInitialization(stateStore.service, identity));
  await Effect.runPromise(initialization.recordCreation);
  const plan = makeAppPlanFixture({
    id: AppId.make("scratch-cwd-111111"),
    name: "scratch-cwd-111111",
    slug: "scratch-cwd-111111",
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: ProviderId.make("lando"),
    services: {
      [ServiceName.make("web")]: makeServicePlanFixture({
        type: "compose",
        provider: ProviderId.make("lando"),
        artifact: { kind: "ref" as const, ref: "alpine:3.20" },
      }),
    },
    stores: [{ name: "data", scope: "app" as const, kind: "data" as const }],
  });
  let volumeExists = true;
  const provider = {
    ...TestRuntimeProvider,
    locateVolume: (ref: { store: string }) =>
      Effect.succeed(
        volumeExists
          ? {
              coordinationKey: JSON.stringify(["endpoint:test", ref.store]),
              nativeName: ref.store,
              presence: "present" as const,
            }
          : {
              coordinationKey: JSON.stringify(["endpoint:test", ref.store]),
              nativeName: ref.store,
              presence: "absent" as const,
            },
      ),
  };
  expect(planDataId(plan)).toBe(plan.id);
  const locks: string[] = [];
  const lockedStore: StateStoreShape = {
    ...stateStore.service,
    withLock: (key, body, options) =>
      Effect.sync(() => {
        locks.push(key);
      }).pipe(Effect.andThen(stateStore.service.withLock(key, body, options))),
  };
  const provide = <A, E>(effect: Effect.Effect<A, E, StateStore | RuntimeProviderRegistry>) =>
    effect.pipe(
      Effect.provideService(StateStore, lockedStore),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
      ),
    );
  await Effect.runPromise(
    provide(cleanupScratchOwnedState({ plan, provider, keepVolumes: true, explicit: true })),
  );
  expect((await Effect.runPromise(initialization.read))?.state._tag).toBe("fresh");
  // A volume the cleanup could not remove keeps its receipt for the retry.
  await Effect.runPromise(
    provide(cleanupScratchOwnedState({ plan, provider, keepVolumes: false, explicit: true })),
  );
  expect((await Effect.runPromise(initialization.read))?.state._tag).toBe("fresh");
  volumeExists = false;
  await Effect.runPromise(
    provide(cleanupScratchOwnedState({ plan, provider, keepVolumes: false, explicit: true })),
  );
  expect(await Effect.runPromise(initialization.read)).toBeNull();
  expect(locks).toContain(physicalVolumeLockKey(identity.coordinationKey));
});

test.each([
  ["generation only", { generation: "one" }],
  ["owner only", { ownerRoot: GLOBAL_CACHE_OWNER }],
  ["owner and generation", { ownerRoot: GLOBAL_CACHE_OWNER, generation: "one" }],
] as const)("scratch cleanup keeps shared cache records (%s) but retires its own", async (_, proof) => {
  const { service: state } = makeTestStateStore();
  const daemon = switchableEngine();
  const endpoint = "/test.sock";
  const provider = nativeEngineProvider(() => daemon.engine, daemon.info, endpoint);
  const engine = podmanEngineIdentity(await Effect.runPromise(daemon.info), endpoint);
  if (!engine) throw new TypeError("Expected a Podman identity.");
  const shared = { name: "lando-cache-composer", kind: "cache", scope: "global" } as const;
  const local = { name: "scratch-cache", kind: "cache", scope: "app" } as const;
  const plan = makeAppPlanFixture({
    id: AppId.make("scratch-cwd-111111"),
    root,
    identity: planAppIdentity({ root }),
    provider: provider.id,
    services: {},
    stores: [shared, local],
  });
  const interrupt = async (
    { name, scope }: DataStorePlan,
    evidence: Pick<VolumePublicationBeginInput, "ownerRoot" | "generation">,
  ) => {
    const { coordinationKey, nativeName } = await Effect.runPromise(
      provider.locateVolume({ app: plan.id, store: name, scope }),
    );
    const { ownerRoot, generation } = evidence;
    if (ownerRoot && generation) {
      const identity = { coordinationKey, nativeName, ownerRoot, generation, origin: "created" as const };
      const receipt = await Effect.runPromise(volumeInitialization(state, identity));
      await Effect.runPromise(receipt.recordCreation);
    }
    const restore = { key: coordinationKey, nativeName, engine, operation: "restore-native" as const };
    await Effect.runPromise(recordInterruptedPublication(state, { ...restore, ...evidence }));
    return Effect.all([
      readVolumePublication(state, coordinationKey),
      readVolumeInitialization(state, coordinationKey),
    ]);
  };
  const sharedRecords = await interrupt(shared, proof);
  const localRecords = await interrupt(local, { ownerRoot: root, generation: "two" });
  const before = await Effect.runPromise(sharedRecords);

  const skipped = await Effect.runPromise(
    cleanupScratchOwnedState({ plan, provider, keepVolumes: false, explicit: true }).pipe(
      Effect.provideService(StateStore, state),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
      ),
    ),
  );

  expect(skipped).toEqual([]);
  expect(await Effect.runPromise(sharedRecords)).toEqual(before);
  expect(await Effect.runPromise(localRecords)).toEqual([null, null]);
});

test("cleanupScratchOwnedState releases a pre-#2731 cwd scratch's shared cache member from its source app's inventory (#2743)", async () => {
  // Given a source app inventory that also records a cwd scratch's data volume and shared cache.
  const sourceRoot = AbsolutePath.make("/apps/source");
  const providerId = ProviderId.make("test");
  const stateStore = makeTestStateStore();
  const store = makeResourceOwnershipStore(
    providerId,
    makePluginStateStore(stateStore.service, AbsolutePath.make("/state"), {
      enforce: async () => undefined,
      verify: async () => undefined,
    }),
  );
  const planAt = (id: string, stores: AppPlan["stores"], extensions: AppPlan["extensions"]): AppPlan =>
    makeAppPlanFixture({
      id: AppId.make(id),
      name: id,
      slug: id,
      provider: providerId,
      root: sourceRoot,
      identity: planAppIdentity({ root: sourceRoot }),
      services: {},
      stores,
      extensions,
    });
  const source = planAt("source", [{ name: "data", kind: "data", scope: "app" }], {});
  const scratchId = "scratch-cwd-222222";
  const scratch = planAt(
    scratchId,
    [
      { name: "data", kind: "data", scope: "app" },
      { name: "lando-cache-composer", kind: "cache", scope: "global" },
    ],
    { [SCRATCH_EXTENSION_KEY]: { id: scratchId } },
  );
  await Effect.runPromise(Effect.all([store.prepare(source), store.prepare(scratch)]));
  const requests: string[] = [];
  const provider = {
    ...TestRuntimeProvider,
    id: "test",
    locateVolume: (ref: { store: string }) =>
      Effect.succeed({ coordinationKey: ref.store, nativeName: ref.store, presence: "absent" as const }),
    cleanupOwnedResources: makeOwnedResourcesCleanup({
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
    }),
  };

  // When the scratch's owned state is cleaned up.
  await Effect.runPromise(
    cleanupScratchOwnedState({ plan: scratch, provider, keepVolumes: false, explicit: true }).pipe(
      Effect.provideService(StateStore, stateStore.service),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
      ),
    ),
  );

  // Then only the source app's members remain, and the shared cache volume was never inspected.
  const remaining = await Effect.runPromise(store.load(sourceRoot));
  expect(remaining?.appIds).toEqual([source.id]);
  expect(
    new Set(remaining?.groups.flatMap((group) => group.resources).map((resource) => resource.appId)),
  ).toEqual(new Set([source.id]));
  expect(requests.some((request) => request.includes("lando-cache-composer"))).toBe(false);
});
