import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderInternalError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  PHYSICAL_VOLUME_LOCK_TIER,
  PortablePath,
  ServiceName,
  type VolumeIdentity,
  type VolumeRef,
  appIdentityKey,
  landoDependencyEnvironmentStoreName,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import * as StateStoreLayer from "@lando/state-store/service";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { heldVolumeLocks } from "@lando/state-store/volume-lock";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { withPlanVolumeCoordination } from "../../src/lifecycle/volume-coordination.ts";
import { recordCreatedVolume } from "../../src/lifecycle/volume-initialization.ts";
import { settleGoneVolume } from "../../src/lifecycle/volume-removal.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { session, unusedResolver } from "./activation-apply-support.ts";

const identity: VolumeIdentity = {
  coordinationKey: "daemon/data",
  nativeName: "data",
  generation: "one",
  ownerRoot: AbsolutePath.make("/owner"),
  origin: "created",
};
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("test"),
  name: "test",
  slug: "test",
  root: identity.ownerRoot,
  identity: { appRoot: identity.ownerRoot, ownerKey: "owner" },
  services: {
    [ServiceName.make("db")]: makeServicePlanFixture({
      name: ServiceName.make("db"),
      type: "mysql",
      artifact: { kind: "ref", ref: "mysql:8" },
      mounts: [
        { type: "volume", store: "data", target: PortablePath.make("/var/lib/mysql"), readOnly: false },
      ],
    }),
  },
  stores: [{ name: "data", scope: "service", kind: "data" }],
});

test.each(["created", "existing", "adopted", "replaced", "identity-less", "sibling-lookup-fails"] as const)(
  "apply evidence for %s volumes is fail-closed",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "lando-creation-test-"));
    try {
      const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
      const store: StateStoreShape = {
        open: (spec) => live.open({ ...spec, root: { path: AbsolutePath.make(root) } }),
        withLock: (_key, body, _options) => body,
      };
      let observations = 0;
      const provider = {
        id: "test",
        locateVolume: (ref: VolumeRef) =>
          ref.store !== identity.nativeName
            ? Effect.fail(
                new ProviderInternalError({
                  providerId: "test",
                  operation: "locateVolume",
                  message: "Sibling lookup failed.",
                  remediation:
                    "Re-run the command after checking `test` logs for the `locateVolume` failure; if it persists, report the error with that operation name.",
                }),
              )
            : Effect.sync(() => {
                expect(ref.app).toBe(AppId.make(kind === "identity-less" ? "test" : "original"));
                observations += 1;
                return {
                  coordinationKey: identity.coordinationKey,
                  nativeName: identity.nativeName,
                  identity: {
                    ...identity,
                    origin: kind === "adopted" ? ("adopted" as const) : ("created" as const),
                    generation: kind === "replaced" && observations > 1 ? "two" : "one",
                  },
                };
              }),
      };
      const renamedPlan = {
        ...plan,
        identity: { appRoot: identity.ownerRoot, ownerKey: "owner", dataName: "original" },
      };
      const { identity: _identity, ...identityLessPlan } = plan;
      const receiptPlan =
        kind === "identity-less"
          ? identityLessPlan
          : kind === "sibling-lookup-fails"
            ? {
                ...renamedPlan,
                stores: [{ name: "sibling", scope: "app" as const, kind: "data" as const }, ...plan.stores],
              }
            : renamedPlan;
      const recorded = await Effect.runPromiseExit(
        (kind === "existing" ? Effect.void : recordCreatedVolume(provider, receiptPlan, identity)).pipe(
          Effect.provideService(StateStore, store),
        ),
      );
      // An identity that cannot be re-verified as this creation fails the apply instead of skipping.
      expect(recorded._tag).toBe(kind === "adopted" || kind === "replaced" ? "Failure" : "Success");
      if (recorded._tag === "Failure") {
        expect(JSON.stringify(recorded.cause)).toContain("could not be verified before recording");
      }
      const state = await Effect.runPromise(volumeInitialization(store, identity));
      expect((await Effect.runPromise(state.read))?.state._tag ?? "unknown").toBe(
        kind === "created" || kind === "identity-less" || kind === "sibling-lookup-fails"
          ? "fresh"
          : "unknown",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a rejected creation receipt fails instead of allowing service startup", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-creation-conflict-test-"));
  try {
    const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
    const store: StateStoreShape = {
      open: (spec) => live.open({ ...spec, root: { path: AbsolutePath.make(root) } }),
      withLock: (_key, body, _options) => body,
    };
    const conflicting = await Effect.runPromise(
      volumeInitialization(store, {
        ...identity,
        ownerRoot: AbsolutePath.make("/other-owner"),
      }),
    );
    await Effect.runPromise(conflicting.recordCreation);
    const provider = {
      id: "test",
      locateVolume: () =>
        Effect.succeed({
          coordinationKey: identity.coordinationKey,
          nativeName: identity.nativeName,
          identity,
        }),
    };
    const error = await Effect.runPromise(
      recordCreatedVolume(provider, plan, identity).pipe(
        Effect.provideService(StateStore, store),
        Effect.flip,
      ),
    );
    expect(error).toMatchObject({ _tag: "ProviderInternalError", operation: "record-volume-creation" });
    const initialization = await Effect.runPromise(volumeInitialization(store, identity));
    expect(await Effect.runPromise(initialization.read)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("created-volume persistence reuses the active lifecycle volume lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-creation-lock-test-"));
  try {
    const live = await Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));
    let lockCalls = 0;
    const store: StateStoreShape = {
      open: (spec) => live.open({ ...spec, root: { path: AbsolutePath.make(root) } }),
      withLock: (_key, body) =>
        Effect.sync(() => {
          lockCalls += 1;
        }).pipe(Effect.andThen(body)),
    };
    const coordinatedPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      stores: [{ name: "data", scope: "service", kind: "data" }],
      primaryService: plan.primaryService,
    });
    const provider = {
      id: "test",
      locateVolume: () =>
        Effect.succeed({
          coordinationKey: identity.coordinationKey,
          nativeName: identity.nativeName,
          identity,
        }),
    };

    await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: coordinatedPlan,
        provider,
        stateStore: store,
        body: () =>
          recordCreatedVolume(provider, coordinatedPlan, identity).pipe(
            Effect.provideService(StateStore, store),
          ),
      }),
    );

    expect(lockCalls).toBe(1);
    const state = await Effect.runPromise(volumeInitialization(store, identity));
    expect((await Effect.runPromise(state.read))?.state._tag).toBe("fresh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const dependencyStore = landoDependencyEnvironmentStoreName("test", "npm", "a".repeat(40));
const dependencyIdentity: VolumeIdentity = {
  ...identity,
  nativeName: dependencyStore,
  coordinationKey: `daemon/${dependencyStore}`,
};
const location = { coordinationKey: dependencyIdentity.coordinationKey, nativeName: dependencyStore };
const created = { ...location, identity: dependencyIdentity };
const dependencyPlan = makeAppPlanFixture({
  ...plan,
  services: {},
  stores: [{ name: dependencyStore, scope: "app", kind: "data" }],
});

const creationReceiptResult = <E>(effect: Effect.Effect<unknown, E>) =>
  Effect.gen(function* () {
    const outcome = yield* Effect.exit(effect);
    const store = yield* StateStore;
    const state = yield* volumeInitialization(store, dependencyIdentity);
    const receipt = yield* state.read;
    return { outcome: outcome._tag, receipt };
  });

test.each([
  [1, "coordinationKey"],
  [1, "nativeName"],
  [2, "coordinationKey"],
  [2, "nativeName"],
] as const)("refuses a contradictory locator on lookup %s field %s", async (lookup, field) => {
  const stateStore = makeTestStateStore();
  let reads = 0;
  const provider = {
    id: "test",
    locateVolume: () => Effect.sync(() => (++reads === lookup ? { ...created, [field]: "other" } : created)),
  };
  const result = await Effect.runPromise(
    creationReceiptResult(recordCreatedVolume(provider, dependencyPlan, dependencyIdentity)).pipe(
      Effect.provideService(StateStore, stateStore.service),
    ),
  );
  expect(result).toEqual({ outcome: "Failure", receipt: null });
});

test.each([
  ["key", { ...location, coordinationKey: `elsewhere/${dependencyStore}`, presence: "absent" }],
  ["generation", { ...location, identity: { ...dependencyIdentity, generation: "previous" } }],
  ["origin", { ...location, identity: { ...dependencyIdentity, origin: "adopted" } }],
  ["absent", { ...location, presence: "absent" }],
] as const)("checks the coordinated binding before recording creation (%s)", async (field, admitted) => {
  const stateStore = makeTestStateStore();
  let creating = false;
  const provider = {
    id: "test",
    locateVolume: () => Effect.sync(() => (creating ? created : admitted)),
  };
  const result = await Effect.runPromise(
    creationReceiptResult(
      withPlanVolumeCoordination({
        plan: dependencyPlan,
        provider,
        stateStore: stateStore.service,
        body: () =>
          Effect.gen(function* () {
            creating = true;
            yield* recordCreatedVolume(provider, dependencyPlan, dependencyIdentity);
          }),
      }),
    ).pipe(Effect.provideService(StateStore, stateStore.service)),
  );
  expect(creating).toBe(true);
  if (field === "absent") {
    expect(result.outcome).toBe("Success");
    expect(result.receipt?.identity).toEqual(dependencyIdentity);
  } else expect(result).toEqual({ outcome: "Failure", receipt: null });
});

test("cooperative cancellation waits for the creation receipt persist step", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-creation-interrupt-test-"));
  try {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* StateStore.pipe(Effect.provide(StateStoreLayer.layer));
          const writing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const interruptRequested = yield* Deferred.make<void>();
          const store: StateStoreShape = {
            open: (spec) =>
              live.open({ ...spec, root: { path: AbsolutePath.make(root) } }).pipe(
                Effect.map((bucket) => ({
                  ...bucket,
                  mutate: (update) =>
                    Deferred.succeed(writing, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(bucket.mutate(update)),
                    ),
                })),
              ),
            withLock: (_key, body, _options) => body,
          };
          const provider = {
            id: "test",
            locateVolume: () =>
              Effect.succeed({
                coordinationKey: identity.coordinationKey,
                nativeName: identity.nativeName,
                identity,
              }),
          };
          const writer = yield* Effect.forkChild(
            recordCreatedVolume(provider, plan, identity).pipe(Effect.provideService(StateStore, store)),
          );
          yield* Deferred.await(writing);
          const interrupter = yield* Effect.forkChild(
            Deferred.succeed(interruptRequested, undefined).pipe(Effect.andThen(Fiber.interrupt(writer))),
          );
          yield* Deferred.await(interruptRequested);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(interrupter);
          const exit = yield* Fiber.await(writer);
          const initialization = yield* volumeInitialization(store, identity);
          return { exit, record: yield* initialization.read };
        }),
      ),
    );
    expect(Exit.isFailure(result.exit)).toBe(true);
    expect(result.record?.state._tag).toBe("fresh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  {
    label: "plugin explicit global",
    appId: "global",
    root: AbsolutePath.make("/data/global"),
    storeName: "lando-ssh-agent",
    expectedTier: PHYSICAL_VOLUME_LOCK_TIER.globalApp,
  },
  {
    label: "dependency environment",
    appId: "app",
    root: AbsolutePath.make("/apps/app"),
    storeName: landoDependencyEnvironmentStoreName("app", "composer", "a".repeat(40)),
    expectedTier: PHYSICAL_VOLUME_LOCK_TIER.default,
  },
] as const)(
  "activation and creation receipt lock $label at the activation tier",
  async ({ appId, root, storeName, expectedTier }) => {
    const receiptPlan: AppPlan = makeAppPlanFixture({
      id: AppId.make(appId),
      name: appId,
      slug: appId,
      root,
      identity: {
        appRoot: root,
        ownerKey: appIdentityKey("owner", root),
        dataRoot: AbsolutePath.make("/data/local"),
      },
      services: {},
      stores: [{ name: storeName, scope: "service", kind: "data" }],
    });
    const fact: VolumeIdentity = {
      coordinationKey: JSON.stringify(["endpoint:test", storeName]),
      nativeName: storeName,
      generation: "first",
      ownerRoot: root,
      origin: "created",
    };
    const stateStore = makeTestStateStore();
    const { certificates } = await Effect.runPromise(prepareServiceCertificates(receiptPlan));
    let heldDuringReceipt: number[] = [];
    const provider = await Effect.runPromise(
      prepareProvider({
        ...TestRuntimeProvider,
        locateVolume: () =>
          Effect.succeed({
            coordinationKey: fact.coordinationKey,
            nativeName: fact.nativeName,
            identity: fact,
            labels: { [LANDO_DATA_ROOT_LABEL]: "/data/local" },
            presence: "present" as const,
          }),
        apply: (_applied, options) =>
          Effect.gen(function* () {
            if (options.onVolumeCreated === undefined) return yield* Effect.die("Missing creation recorder");
            const held = yield* heldVolumeLocks;
            heldDuringReceipt = [...held.values()].map((entry) => entry.tier);
            yield* options.onVolumeCreated(fact);
            return { changed: true };
          }),
      }),
    );

    await Effect.runPromise(
      applyActivation({
        provider,
        plan: receiptPlan,
        certificates,
        reconcile: false,
        environment: session,
      }).pipe(
        Effect.provideService(StateStore, stateStore.service),
        Effect.provideService(EnvironmentValueResolver, unusedResolver),
        Effect.provide(HostMountPoints.layer),
      ),
    );

    expect(heldDuringReceipt).toContain(expectedTier);
    const initialization = await Effect.runPromise(volumeInitialization(stateStore.service, fact));
    expect((await Effect.runPromise(initialization.read))?.state._tag).toBe("fresh");
  },
);

test("settling a verified scratch deletion removes that generation and ignores keep-volumes replacements", async () => {
  const stateStore = makeTestStateStore();
  const initialization = await Effect.runPromise(volumeInitialization(stateStore.service, identity));
  await Effect.runPromise(initialization.recordCreation);
  await Effect.runPromise(
    settleGoneVolume(identity).pipe(Effect.provideService(StateStore, stateStore.service)),
  );
  expect(await Effect.runPromise(initialization.read)).toBeNull();
  const replacement = { ...identity, generation: "two" };
  const next = await Effect.runPromise(volumeInitialization(stateStore.service, replacement));
  await Effect.runPromise(next.recordCreation);
  await Effect.runPromise(
    settleGoneVolume(identity).pipe(Effect.provideService(StateStore, stateStore.service)),
  );
  expect((await Effect.runPromise(next.read))?.identity.generation).toBe("two");
});

test("recordCreatedVolume persists verified creation receipts for global cache stores", async () => {
  const stateStore = makeTestStateStore();
  const cacheIdentity: VolumeIdentity = {
    coordinationKey: "daemon/lando-cache-node-packages",
    nativeName: "lando-cache-node-packages",
    generation: "cache-gen-1",
    ownerRoot: AbsolutePath.make("/.lando/global-cache"),
    origin: "created",
  };
  const cachePlan: AppPlan = makeAppPlanFixture({
    ...plan,
    stores: [
      ...plan.stores,
      { name: cacheIdentity.nativeName, scope: "global", kind: "cache", key: "node-packages" },
    ],
  });
  const provider = {
    id: "test",
    locateVolume: (ref: VolumeRef) =>
      Effect.succeed({
        coordinationKey:
          ref.store === cacheIdentity.nativeName ? cacheIdentity.coordinationKey : `daemon/${ref.store}`,
        nativeName: ref.store,
        identity: ref.store === cacheIdentity.nativeName ? cacheIdentity : identity,
      }),
  };

  await Effect.runPromise(
    recordCreatedVolume(provider, cachePlan, cacheIdentity).pipe(
      Effect.provideService(StateStore, stateStore.service),
    ),
  );

  const handle = await Effect.runPromise(volumeInitialization(stateStore.service, cacheIdentity));
  const record = await Effect.runPromise(handle.read);
  expect(record?.identity).toEqual(cacheIdentity);
  expect(record?.state._tag).toBe("fresh");
  expect(record?.root).toBe("pending");
});
