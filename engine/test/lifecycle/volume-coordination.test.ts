import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError, StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import { MessageWarnEvent } from "@lando/sdk/events";
import { AbsolutePath, AppId, type AppPlan, type VolumeRef, planDataId } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  EventService,
  RuntimeProviderRegistry,
  StateStore,
  type StateStoreShape,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import * as StateStoreLayer from "@lando/state-store/service";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { heldVolumeLocks } from "@lando/state-store/volume-lock";
import { Cause, Deferred, Effect, Exit, Fiber, Ref, Result, Schema, Stream } from "effect";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import {
  coordinatedVolume,
  verifyActiveVolumeCoordination,
  withPlanVolumeCoordination,
} from "../../src/lifecycle/volume-coordination.ts";
import { withHeldVolumesRemoved } from "../../src/lifecycle/volume-removal.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { makeTestStateStore, recordInterruptedPublication } from "../../src/testing/state-store.ts";
import { session, unusedResolver } from "./activation-apply-support.ts";

const coordinationKey = (name: string) => JSON.stringify(["endpoint:test", name]);
const identity = { appRoot: AbsolutePath.make("/apps/app"), ownerKey: "owner" };
const plan = makeAppPlanFixture({
  id: AppId.make("app"),
  name: "App",
  slug: "app",
  root: AbsolutePath.make("/apps/app"),
  identity,
  services: {},
  stores: [
    { name: "zeta", scope: "app", kind: "data" },
    { name: "alpha", scope: "app", kind: "data" },
    { name: "alias", scope: "global", kind: "cache", key: "npm" },
  ],
});

let root = "";
let previousUserDataRoot: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-volume-coordination-"));
  previousUserDataRoot = process.env.LANDO_USER_DATA_ROOT;
  process.env.LANDO_USER_DATA_ROOT = root;
});

afterEach(async () => {
  if (previousUserDataRoot === undefined) process.env.LANDO_USER_DATA_ROOT = undefined;
  else process.env.LANDO_USER_DATA_ROOT = previousUserDataRoot;
  await rm(root, { recursive: true, force: true });
});

const liveStore = (): Promise<StateStoreShape> =>
  Effect.runPromise(StateStore.pipe(Effect.provide(StateStoreLayer.layer)));

describe("physical volume lifecycle coordination", () => {
  test("cold-cache launches overlap before apply and serialize only their applies", async () => {
    const store = await liveStore();
    const nativeName = "lando-cache-composer";
    const key = coordinationKey(nativeName);
    const cache = { name: nativeName, kind: "cache", scope: "global" } as const;
    const first = { ...plan, stores: [cache] };
    const second = { ...first, id: AppId.make("second"), root: AbsolutePath.make("/apps/second") };
    await Effect.runPromise(
      Effect.gen(function* () {
        const firstPrepared = yield* Deferred.make<void>();
        const secondPrepared = yield* Deferred.make<void>();
        const firstApplying = yield* Deferred.make<void>();
        const secondApplying = yield* Deferred.make<void>();
        const secondWaiting = yield* Deferred.make<void>();
        const finishFirstApply = yield* Deferred.make<void>();
        const finishFirstLaunch = yield* Deferred.make<void>();
        let presence: "absent" | "present" = "absent";
        const modes: Array<string | undefined> = [];
        const stateStore: StateStoreShape = {
          ...store,
          withLock: (lockKey, body, options) =>
            Effect.gen(function* () {
              if (lockKey === physicalVolumeLockKey(key)) {
                modes.push(options?.mode);
                if (modes.length === 2) yield* Deferred.succeed(secondWaiting, undefined);
              }
              return yield* store.withLock(lockKey, body, options);
            }),
        };
        const provider = yield* prepareProvider({
          ...TestRuntimeProvider,
          capabilities: { ...TestRuntimeProvider.capabilities, serializesVolumeCopyUp: true },
          locateVolume: ({ store }) =>
            Effect.sync(() => ({
              nativeName: store,
              coordinationKey: coordinationKey(store),
              presence,
            })),
          apply: (applied) =>
            Effect.gen(function* () {
              if (applied.id === first.id) {
                yield* Deferred.succeed(firstApplying, undefined);
                yield* Deferred.await(finishFirstApply);
                presence = "present";
              } else {
                yield* Deferred.succeed(secondApplying, undefined);
              }
              return { changed: true };
            }),
        });
        const launch = (
          plan: AppPlan,
          prepared: Deferred.Deferred<void>,
          otherPrepared: Deferred.Deferred<void>,
          gate: Effect.Effect<void>,
        ) =>
          withPlanVolumeCoordination({
            plan,
            provider,
            stateStore,
            body: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(prepared, undefined);
                yield* Deferred.await(otherPrepared);
                yield* gate;
                const { certificates } = yield* prepareServiceCertificates(plan);
                yield* applyActivation({
                  plan,
                  provider,
                  certificates,
                  reconcile: false,
                  environment: session,
                });
                if (plan.id === first.id) yield* Deferred.await(finishFirstLaunch);
              }),
          }).pipe(
            Effect.provideService(StateStore, stateStore),
            Effect.provideService(EnvironmentValueResolver, unusedResolver),
          );
        const left = yield* Effect.forkChild(launch(first, firstPrepared, secondPrepared, Effect.void));
        const right = yield* Effect.forkChild(
          launch(second, secondPrepared, firstPrepared, Deferred.await(firstApplying)),
        );
        yield* Deferred.await(secondWaiting);
        expect((yield* Deferred.poll(secondApplying))._tag).toBe("None");
        yield* Deferred.succeed(finishFirstApply, undefined);
        yield* Fiber.join(right);
        expect(modes).toEqual(["exclusive", "exclusive", "shared"]);
        yield* Deferred.succeed(finishFirstLaunch, undefined);
        yield* Fiber.join(left);
      }).pipe(Effect.timeout("3 seconds")),
    );
  });

  test("admission coordinates renamed data stores but does not locate global caches", async () => {
    const refs: VolumeRef[] = [];
    const renamed = { ...plan, identity: { ...identity, dataName: "original" } };
    await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: renamed,
        stateStore: await liveStore(),
        provider: {
          id: "test",
          locateVolume: (ref) =>
            Effect.sync(() => {
              refs.push(ref);
              return { coordinationKey: coordinationKey(ref.store), nativeName: ref.store };
            }),
        },
        body: (coordination) => coordination.verify,
      }),
    );
    expect([...new Set(refs.map((ref) => ref.app))]).toEqual([AppId.make("original")]);
    expect([...new Set(refs.map((ref) => ref.store))].sort()).toEqual(["alpha", "zeta"]);
  });
  test.each([0, 1, 2])("preserves provider failure on observation %d", async (failureAt) => {
    // Given a provider that becomes unavailable during locate, lock verification, or body verification.
    const store = await liveStore();
    const failure = new ProviderUnavailableError({
      providerId: "lando",
      operation: "ensureRuntime",
      message: "Managed runtime is unavailable",
      remediation: "Run lando setup",
    });
    let calls = 0;
    const provider = {
      id: "lando",
      locateVolume: () =>
        Effect.suspend(() =>
          calls++ === failureAt
            ? Effect.fail(failure)
            : Effect.succeed({ coordinationKey: "native", nativeName: "data" }),
        ),
    };
    // When coordination reaches that observation.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: { ...plan, stores: plan.stores.slice(0, 1) },
        provider,
        stateStore: store,
        body: (coordination) => coordination.verify,
      }).pipe(Effect.result),
    );
    // Then the original tag, message, and remediation survive unchanged.
    if (result._tag !== "Failure") throw new TypeError("expected provider failure");
    expect(result.failure).toBe(failure);
  });

  test("names the owning folder and recovery choices when another app owns a volume", async () => {
    // Given a store whose physical volume belongs to a different app root.
    const store = await liveStore();
    let mutated = false;
    const ownerRoot = AbsolutePath.make("/apps/old-app");
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({
          coordinationKey: coordinationKey(ref.store),
          nativeName: `app_${ref.store}`,
          identity: {
            coordinationKey: coordinationKey(ref.store),
            nativeName: `app_${ref.store}`,
            generation: "one",
            ownerRoot,
            origin: "created" as const,
          },
        }),
    };

    // When lifecycle coordination observes that owner.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan,
        provider,
        stateStore: store,
        body: () =>
          Effect.sync(() => {
            mutated = true;
          }),
      }).pipe(Effect.result),
    );

    // Then it refuses mutation with the store, both roots, and actionable recovery.
    expect(mutated).toBe(false);
    if (result._tag !== "Failure") throw new TypeError("expected ownership refusal");
    expect(result.failure).toMatchObject({ _tag: "VolumeOperationError", store: "zeta" });
    expect(result.failure.message).toContain("app_zeta (store zeta)");
    expect(result.failure.message).toContain(ownerRoot);
    expect(result.failure.message).toContain(plan.root);
    expect(result.failure.remediation).toContain(`lando destroy --root ${ownerRoot} --volumes`);
    expect(result.failure.remediation).toContain("name:");
    expect(result.failure.remediation).toContain("lando doctor");
  });

  test("points at scratch:destroy when a scratch app's managed root owns the volume", async () => {
    // Given a store whose physical volume belongs to a scratch app in this data root.
    const store = await liveStore();
    const dataRoot = AbsolutePath.make("/data");
    const scoped: AppPlan = makeAppPlanFixture({
      ...plan,
      identity: { ...identity, dataRoot },
      primaryService: plan.primaryService,
    });
    const ownerRoot = AbsolutePath.make(join(dataRoot, "scratch", "scratch-shop-a1b2c3", "root"));
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({
          coordinationKey: coordinationKey(ref.store),
          nativeName: `app_${ref.store}`,
          identity: {
            coordinationKey: coordinationKey(ref.store),
            nativeName: `app_${ref.store}`,
            generation: "one",
            ownerRoot,
            origin: "created" as const,
          },
        }),
    };

    // When lifecycle coordination observes that owner.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({ plan: scoped, provider, stateStore: store, body: () => Effect.void }).pipe(
        Effect.result,
      ),
    );

    // Then recovery names the scratch command, not a destroy of the scratch's internal root.
    if (result._tag !== "Failure") throw new TypeError("expected ownership refusal");
    expect(result.failure.message).toContain("belongs to scratch app scratch-shop-a1b2c3");
    expect(result.failure.remediation).toContain("lando scratch:destroy scratch-shop-a1b2c3");
    expect(result.failure.remediation).not.toContain("--root");
  });

  test.each([false, true])(
    "startup accepts an unlabeled volume only with a verified receipt (%s)",
    async (recorded) => {
      const scoped: AppPlan = makeAppPlanFixture({
        ...plan,
        identity: { ...identity, dataRoot: AbsolutePath.make(root) },
        stores: [{ name: "zeta", scope: "app", kind: "data" }],
        primaryService: plan.primaryService,
      });
      const nativeName = "app_zeta";
      const locator = {
        coordinationKey: coordinationKey(nativeName),
        nativeName,
        presence: "present",
        labels: { "dev.lando.volume-instance": "one" },
        identity: {
          coordinationKey: coordinationKey(nativeName),
          nativeName,
          generation: "one",
          ownerRoot: plan.root,
          origin: "created",
        },
      } as const;
      const stateStore = await liveStore();
      const result = await Effect.runPromise(
        withPlanVolumeCoordination({
          plan: scoped,
          provider: { id: plan.provider, locateVolume: () => Effect.succeed(locator) },
          stateStore,
          body: () => Effect.succeed("admitted"),
        }).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([plan.provider]),
              select: () => Effect.succeed(TestRuntimeProvider),
              appliedPlansFor: () => Effect.succeed([]),
              appliedState: () => Effect.die("unexpected teardown"),
              resourceOwnership: () =>
                Effect.succeed({
                  appRoot: plan.root,
                  ownerKey: identity.ownerKey,
                  providerId: plan.provider,
                  appIds: [plan.id],
                  members: [
                    {
                      kind: "volume",
                      nativeName,
                      appId: plan.id,
                      ...(recorded ? { dataRoot: AbsolutePath.make(root), volumeInstance: "one" } : {}),
                    },
                  ],
                }),
            }),
          ),
          Effect.result,
        ),
      );
      expect(result).toMatchObject(
        recorded
          ? { _tag: "Success", success: "admitted" }
          : { _tag: "Failure", failure: { _tag: "VolumeOperationError", store: "zeta" } },
      );
    },
  );

  test("sorts and deduplicates provider locators before acquiring advisory locks", async () => {
    // Given three plan stores where two provider locators identify one physical volume.
    const live = await liveStore();
    const acquired: string[] = [];
    const store: StateStoreShape = {
      ...live,
      withLock: (key, body, options) =>
        live.withLock(key, Effect.sync(() => acquired.push(key)).pipe(Effect.andThen(body)), options),
    };
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({
          coordinationKey: coordinationKey(ref.store === "alias" ? "alpha" : ref.store),
          nativeName: ref.store === "alias" ? "alpha" : ref.store,
        }),
    };

    // When the lifecycle body coordinates every declared store.
    await Effect.runPromise(
      withPlanVolumeCoordination({ plan, provider, stateStore: store, body: () => Effect.void }),
    );

    // Then each physical key is acquired once in stable lexical order.
    expect(acquired).toEqual(
      [coordinationKey("alpha"), coordinationKey("zeta")].sort().map(physicalVolumeLockKey),
    );
  });

  test("serializes a SQL writer and lifecycle mutation on the same physical key", async () => {
    // Given SQL holds the real advisory lock used by the lifecycle coordinator.
    const store = await liveStore();
    const sqlEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseSql = await Effect.runPromise(Deferred.make<void>());
    const lifecycleEntered = await Effect.runPromise(Deferred.make<void>());
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const sql = Effect.runFork(
      store.withLock(
        physicalVolumeLockKey(coordinationKey("alpha")),
        Deferred.succeed(sqlEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseSql))),
      ),
    );
    await Effect.runPromise(Deferred.await(sqlEntered));
    const sharedStore = plan.stores[1];
    if (sharedStore === undefined) throw new TypeError("expected shared store fixture");

    // When lifecycle coordination targets the same provider locator.
    const lifecycle = Effect.runFork(
      withPlanVolumeCoordination({
        plan: { ...plan, stores: [sharedStore] },
        provider,
        stateStore: store,
        body: () => Deferred.succeed(lifecycleEntered, undefined),
      }),
    );
    const beforeRelease = await Effect.runPromise(Deferred.poll(lifecycleEntered));
    await Effect.runPromise(Deferred.succeed(releaseSql, undefined));
    await Effect.runPromise(Fiber.join(sql));
    await Effect.runPromise(Fiber.join(lifecycle));

    // Then lifecycle cannot enter until SQL releases the shared primitive.
    expect(beforeRelease._tag).toBe("None");
    expect((await Effect.runPromise(Deferred.poll(lifecycleEntered)))._tag).toBe("Some");
  });

  test("rebinds to a post-lock observation when generation changes while waiting", async () => {
    // Given the first observation names generation one while another writer holds its lock.
    const store = await liveStore();
    const lockEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseLock = await Effect.runPromise(Deferred.make<void>());
    let generation = "one";
    let boundGeneration: string | undefined;
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({
          coordinationKey: coordinationKey(ref.store),
          nativeName: ref.store,
          presence: "present" as const,
          identity: {
            coordinationKey: coordinationKey(ref.store),
            nativeName: ref.store,
            generation,
            ownerRoot: plan.root,
            origin: "created" as const,
          },
        }),
    };
    const blocker = Effect.runFork(
      store.withLock(
        physicalVolumeLockKey(coordinationKey("alpha")),
        Deferred.succeed(lockEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseLock))),
      ),
    );
    await Effect.runPromise(Deferred.await(lockEntered));
    const sharedStore = plan.stores[1];
    if (sharedStore === undefined) throw new TypeError("expected shared store fixture");

    // When the volume is replaced before lifecycle acquires the same lock.
    const lifecycle = Effect.runFork(
      withPlanVolumeCoordination({
        plan: { ...plan, stores: [sharedStore] },
        provider,
        stateStore: store,
        body: (coordination) =>
          Effect.sync(() => {
            boundGeneration = coordination.locators[0]?.identity?.generation;
          }),
      }),
    );
    generation = "two";
    await Effect.runPromise(Deferred.succeed(releaseLock, undefined));
    await Effect.runPromise(Fiber.join(blocker));
    await Effect.runPromise(Fiber.join(lifecycle));

    // Then coordination binds the post-lock observation instead of failing the pre-lock snapshot.
    expect(boundGeneration).toBe("two");
  });

  test("allows a nested lifecycle phase to reuse locks already held by its fiber", async () => {
    const store = await liveStore();
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const sharedStore = plan.stores[1];
    if (sharedStore === undefined) throw new TypeError("expected shared store fixture");
    const sharedPlan = { ...plan, stores: [sharedStore] };

    const completed = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: sharedPlan,
        provider,
        stateStore: store,
        body: () =>
          withPlanVolumeCoordination({
            plan: sharedPlan,
            provider,
            stateStore: store,
            body: () => Effect.succeed("nested"),
          }),
      }).pipe(Effect.timeout("1 second")),
    );

    expect(completed).toBe("nested");
  });

  test("a nested phase whose plan adds volumes locks only the keys its fiber does not hold", async () => {
    // Given an outer phase holding one store and a nested phase whose plan also names a second store,
    // like a rebuild's halt tearing down an applied plan that still has a removed service's volumes.
    const store = await liveStore();
    const locked: string[] = [];
    const recordingStore: StateStoreShape = {
      ...store,
      withLock: (key, body, options) =>
        Effect.suspend(() => {
          locked.push(key);
          return store.withLock(key, body, options);
        }),
    };
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const [zeta, alpha] = plan.stores;
    if (zeta === undefined || alpha === undefined) throw new TypeError("expected store fixtures");

    // When
    const completed = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: { ...plan, stores: [alpha] },
        provider,
        stateStore: recordingStore,
        body: () =>
          withPlanVolumeCoordination({
            plan: { ...plan, stores: [alpha, zeta] },
            provider,
            stateStore: recordingStore,
            body: (coordination) => coordination.verify.pipe(Effect.as("nested")),
          }),
      }).pipe(Effect.timeout("1 second")),
    );

    // Then
    expect(completed).toBe("nested");
    expect(locked).toEqual([
      physicalVolumeLockKey(coordinationKey("alpha")),
      physicalVolumeLockKey(coordinationKey("zeta")),
    ]);
  });

  test("locks the union of a plan and its additional plans once in sorted order", async () => {
    // Given a desired plan with one store and an applied plan that also names a removed service's store.
    const store = await liveStore();
    const locked: string[] = [];
    const recordingStore: StateStoreShape = {
      ...store,
      withLock: (key, body, options) =>
        Effect.suspend(() => {
          locked.push(key);
          return store.withLock(key, body, options);
        }),
    };
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const [zeta, alpha] = plan.stores;
    if (zeta === undefined || alpha === undefined) throw new TypeError("expected store fixtures");
    const desired = { ...plan, stores: [zeta] };
    const applied = { ...plan, id: AppId.make("applied"), stores: [alpha, zeta] };
    const observed: string[] = [];
    const observer = {
      ...provider,
      locateVolume: (ref: { readonly store: string }) =>
        Effect.sync(() => observed.push(ref.store)).pipe(Effect.andThen(provider.locateVolume(ref))),
    };

    // When coordination covers the desired and applied plans as one union.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: desired,
        additionalPlans: [applied],
        provider,
        stateStore: recordingStore,
        body: () => verifyActiveVolumeCoordination(observer).pipe(Effect.as("union")),
      }).pipe(Effect.timeout("1 second")),
    );

    // Then each physical key is acquired once in sorted order and the body verifies the union.
    expect(result).toBe("union");
    expect(locked).toEqual([
      physicalVolumeLockKey(coordinationKey("alpha")),
      physicalVolumeLockKey(coordinationKey("zeta")),
    ]);
    expect(observed).toEqual(["alpha", "zeta"]);
  });

  test("a nested phase covered by the union short-circuits and keeps the union bindings", async () => {
    // Given a captured context from before coordination and an outer union of desired and applied plans.
    const store = await liveStore();
    const locked: string[] = [];
    const recordingStore: StateStoreShape = {
      ...store,
      withLock: (key, body, options) =>
        Effect.suspend(() => {
          locked.push(key);
          return store.withLock(key, body, options);
        }),
    };
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const [zeta, alpha] = plan.stores;
    if (zeta === undefined || alpha === undefined) throw new TypeError("expected store fixtures");
    const desired = { ...plan, stores: [zeta] };
    const applied = { ...plan, id: AppId.make("applied"), stores: [alpha, zeta] };
    const observed: string[] = [];
    const observer = {
      ...provider,
      locateVolume: (ref: { readonly store: string }) =>
        Effect.sync(() => observed.push(ref.store)).pipe(Effect.andThen(provider.locateVolume(ref))),
    };

    // When the halt-style nested phase runs inside the stale context it captured before coordination.
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Effect.context<never>();
        yield* withPlanVolumeCoordination({
          plan: desired,
          additionalPlans: [applied],
          provider,
          stateStore: recordingStore,
          body: () =>
            withPlanVolumeCoordination({
              plan: applied,
              provider,
              stateStore: recordingStore,
              body: () => verifyActiveVolumeCoordination(observer).pipe(Effect.as("nested")),
            }).pipe(Effect.provide(captured)),
        }).pipe(Effect.provide(captured));
        return observed;
      }).pipe(Effect.timeout("1 second")),
    );

    // Then no key is reacquired and verification inside the nested body still sees both plans' volumes.
    expect(result).toEqual(["alpha", "zeta"]);
    expect(locked).toEqual([
      physicalVolumeLockKey(coordinationKey("alpha")),
      physicalVolumeLockKey(coordinationKey("zeta")),
    ]);
  });

  test("rejects a nested expansion that sorts below a key its fiber already holds", async () => {
    // Given an outer phase holding the higher-sorted key.
    const store = await liveStore();
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const [zeta, alpha] = plan.stores;
    if (zeta === undefined || alpha === undefined) throw new TypeError("expected store fixtures");

    // When a nested phase needs the lower-sorted key, which would invert the global lock order.
    const result = await Effect.runPromiseExit(
      withPlanVolumeCoordination({
        plan: { ...plan, stores: [zeta] },
        provider,
        stateStore: store,
        body: () =>
          withPlanVolumeCoordination({
            plan: { ...plan, stores: [alpha] },
            provider,
            stateStore: store,
            body: () => Effect.succeed("unreachable"),
          }),
      }).pipe(Effect.timeout("1 second")),
    );

    // Then it dies promptly, names both keys, and calls out the Lando bug instead of deadlocking.
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) {
      const defect = Cause.findDefect(result.cause);
      expect(Result.isSuccess(defect)).toBe(true);
      if (Result.isSuccess(defect)) {
        expect(String(defect.success)).toContain(coordinationKey("alpha"));
        expect(String(defect.success)).toContain(coordinationKey("zeta"));
        expect(String(defect.success)).toContain("Lando bug");
      }
    }
  });

  test("a context captured inside a phase never hides a nested expansion's bindings", async () => {
    // Given an outer phase holding alpha and a nested phase that adds the higher-sorted zeta.
    const store = await liveStore();
    const locked: string[] = [];
    const recordingStore: StateStoreShape = {
      ...store,
      withLock: (key, body, options) =>
        Effect.suspend(() => {
          locked.push(key);
          return store.withLock(key, body, options);
        }),
    };
    const provider = {
      id: "test",
      locateVolume: (ref: { readonly store: string }) =>
        Effect.succeed({ coordinationKey: coordinationKey(ref.store), nativeName: ref.store }),
    };
    const [zeta, alpha] = plan.stores;
    if (zeta === undefined || alpha === undefined) throw new TypeError("expected store fixtures");
    const observed: string[] = [];
    const observer = {
      ...provider,
      locateVolume: (ref: { readonly store: string }) =>
        Effect.sync(() => observed.push(ref.store)).pipe(Effect.andThen(provider.locateVolume(ref))),
    };

    // When the nested phase runs inside the context it captured from the outer body.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: { ...plan, stores: [alpha] },
        provider,
        stateStore: recordingStore,
        body: Effect.fnUntraced(function* () {
          const captured = yield* Effect.context<never>();
          return yield* withPlanVolumeCoordination({
            plan: { ...plan, stores: [alpha, zeta] },
            provider,
            stateStore: recordingStore,
            body: () => verifyActiveVolumeCoordination(observer).pipe(Effect.as("nested")),
          }).pipe(Effect.provide(captured));
        }),
      }).pipe(Effect.timeout("1 second")),
    );

    // Then the nested bindings win over the stale captured context and both locks stay ordered.
    expect(result).toBe("nested");
    expect(observed).toEqual(["alpha", "zeta"]);
    expect(locked).toEqual([
      physicalVolumeLockKey(coordinationKey("alpha")),
      physicalVolumeLockKey(coordinationKey("zeta")),
    ]);
  });

  test("a shared cache with an interrupted import is held exclusively until it is settled", async () => {
    const stateStore = makeTestStateStore().service;
    const cache = { ...plan, stores: plan.stores.filter(({ scope }) => scope === "global") };
    const key = coordinationKey("alias");
    const provider = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, serializesVolumeCopyUp: true },
      locateVolume: () =>
        Effect.succeed({ nativeName: "alias", coordinationKey: key, presence: "present" as const }),
    };
    const mode = withPlanVolumeCoordination({
      plan: cache,
      provider,
      stateStore,
      cachePolicy: "apply",
      body: () => heldVolumeLocks.pipe(Effect.map((held) => held.get(key)?.mode)),
    });
    expect(await Effect.runPromise(mode)).toBe("shared");
    await Effect.runPromise(
      recordInterruptedPublication(stateStore, { key, nativeName: "alias", operation: "import" }),
    );
    expect(await Effect.runPromise(mode)).toBe("exclusive");
  });

  test("two present global-cache activations take shared locks and cross a barrier concurrently", async () => {
    // Given two plans that share one present global cache volume on a real disk StateStore.
    const store = await liveStore();
    const modes: Array<string | undefined> = [];
    const recordingStore: StateStoreShape = {
      ...store,
      withLock: (key, body, options) =>
        Effect.suspend(() => {
          modes.push(options?.mode);
          return store.withLock(key, body, options);
        }),
    };
    const cache = { name: "composer", scope: "global" as const, kind: "cache" as const, key: "composer" };
    const cachePlan = { ...plan, stores: [cache] };
    const otherPlan = { ...cachePlan, id: AppId.make("other"), root: AbsolutePath.make("/apps/other") };
    const locator = {
      coordinationKey: coordinationKey("composer"),
      nativeName: "lando-cache-composer",
      presence: "present" as const,
      identity: {
        coordinationKey: coordinationKey("composer"),
        nativeName: "lando-cache-composer",
        generation: "gen-1",
        ownerRoot: AbsolutePath.make("/global"),
        origin: "created" as const,
      },
    };
    const provider = {
      id: "test",
      locateVolume: () => Effect.succeed(locator),
      capabilities: { serializesVolumeCopyUp: true },
    };
    const leftReady = await Effect.runPromise(Deferred.make<void>());
    const rightReady = await Effect.runPromise(Deferred.make<void>());
    const release = await Effect.runPromise(Deferred.make<void>());

    // When both activations hold the shared cache and wait at a barrier.
    const left = Effect.runFork(
      withPlanVolumeCoordination({
        plan: cachePlan,
        cachePolicy: "apply",
        provider,
        stateStore: recordingStore,
        body: () =>
          Deferred.succeed(leftReady, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("left"),
          ),
      }),
    );
    const right = Effect.runFork(
      withPlanVolumeCoordination({
        plan: otherPlan,
        cachePolicy: "apply",
        provider,
        stateStore: recordingStore,
        body: () =>
          Deferred.succeed(rightReady, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("right"),
          ),
      }),
    );
    await Effect.runPromise(Deferred.await(leftReady).pipe(Effect.timeout("2 seconds")));
    await Effect.runPromise(Deferred.await(rightReady).pipe(Effect.timeout("2 seconds")));
    await Effect.runPromise(Deferred.succeed(release, undefined));
    const results = await Effect.runPromise(
      Effect.all([Fiber.join(left), Fiber.join(right)]).pipe(Effect.timeout("2 seconds")),
    );

    // Then both crossed the checkpoint together under shared mode.
    expect(results).toEqual(["left", "right"]);
    expect(modes).toEqual(["shared", "shared"]);
  });

  test("an absent global cache takes exclusive and rebinds when it appears while waiting", async () => {
    // Given cold-create observation (absent) while another writer holds the physical key.
    const store = await liveStore();
    const modes: Array<string | undefined> = [];
    const attempted = await Effect.runPromise(Deferred.make<void>());
    const recordingStore: StateStoreShape = {
      ...store,
      withLock: (key, body, options) =>
        Effect.suspend(() => {
          modes.push(options?.mode);
          return Deferred.succeed(attempted, undefined).pipe(
            Effect.andThen(store.withLock(key, body, options)),
          );
        }),
    };
    const cache = { name: "composer", scope: "global" as const, kind: "cache" as const, key: "composer" };
    const cachePlan = { ...plan, stores: [cache] };
    const key = coordinationKey("composer");
    let presence: "absent" | "present" = "absent";
    const provider = {
      id: "test",
      capabilities: { serializesVolumeCopyUp: true },
      locateVolume: () =>
        Effect.succeed(
          presence === "absent"
            ? {
                coordinationKey: key,
                nativeName: "lando-cache-composer",
                presence: "absent" as const,
              }
            : {
                coordinationKey: key,
                nativeName: "lando-cache-composer",
                presence: "present" as const,
                identity: {
                  coordinationKey: key,
                  nativeName: "lando-cache-composer",
                  generation: "created-1",
                  ownerRoot: AbsolutePath.make("/global"),
                  origin: "created" as const,
                },
              },
        ),
    };
    const lockEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseLock = await Effect.runPromise(Deferred.make<void>());
    const blocker = Effect.runFork(
      store.withLock(
        physicalVolumeLockKey(key),
        Deferred.succeed(lockEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseLock))),
        { mode: "exclusive", wait: "operation" },
      ),
    );
    await Effect.runPromise(Deferred.await(lockEntered));
    let boundPresence: string | undefined;
    let boundGeneration: string | undefined;

    // When cold create waits, the volume appears, then the exclusive holder releases.
    const lifecycle = Effect.runFork(
      withPlanVolumeCoordination({
        plan: cachePlan,
        cachePolicy: "apply",
        provider,
        stateStore: recordingStore,
        body: (coordination) =>
          Effect.sync(() => {
            boundPresence = coordination.locators[0]?.presence;
            boundGeneration = coordination.locators[0]?.identity?.generation;
          }),
      }),
    );
    await Effect.runPromise(Deferred.await(attempted).pipe(Effect.timeout("2 seconds")));
    presence = "present";
    await Effect.runPromise(Deferred.succeed(releaseLock, undefined));
    await Effect.runPromise(Fiber.join(blocker));
    await Effect.runPromise(Fiber.join(lifecycle).pipe(Effect.timeout("2 seconds")));

    // Then acquisition was exclusive for the absent observation and the body sees the post-lock volume.
    expect(modes).toEqual(["exclusive", "shared"]);
    expect(boundPresence).toBe("present");
    expect(boundGeneration).toBe("created-1");
  });

  test("exclusive purge waits behind shared present-cache holders", async () => {
    // Given a shared holder already inside a present global-cache activation.
    const store = await liveStore();
    const cache = { name: "composer", scope: "global" as const, kind: "cache" as const, key: "composer" };
    const cachePlan = { ...plan, stores: [cache] };
    const locator = {
      coordinationKey: coordinationKey("composer"),
      nativeName: "lando-cache-composer",
      presence: "present" as const,
      identity: {
        coordinationKey: coordinationKey("composer"),
        nativeName: "lando-cache-composer",
        generation: "gen-1",
        ownerRoot: AbsolutePath.make("/global"),
        origin: "created" as const,
      },
    };
    const provider = {
      id: "test",
      locateVolume: () => Effect.succeed(locator),
      capabilities: { serializesVolumeCopyUp: true },
    };
    const sharedEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseShared = await Effect.runPromise(Deferred.make<void>());
    const exclusiveEntered = await Effect.runPromise(Deferred.make<void>());
    const shared = Effect.runFork(
      withPlanVolumeCoordination({
        plan: cachePlan,
        cachePolicy: "apply",
        provider,
        stateStore: store,
        body: () =>
          Deferred.succeed(sharedEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseShared))),
      }),
    );
    await Effect.runPromise(Deferred.await(sharedEntered));

    // When a purge-style exclusive coordination targets the same physical key.
    const exclusive = Effect.runFork(
      withPlanVolumeCoordination({
        plan: cachePlan,
        provider,
        stateStore: store,
        cachePolicy: "purge",
        body: () => Deferred.succeed(exclusiveEntered, undefined),
      }),
    );
    const beforeRelease = await Effect.runPromise(Deferred.poll(exclusiveEntered));
    await Effect.runPromise(Deferred.succeed(releaseShared, undefined));
    await Effect.runPromise(Fiber.join(shared));
    await Effect.runPromise(Fiber.join(exclusive).pipe(Effect.timeout("2 seconds")));

    // Then exclusive could not enter until every shared holder released.
    expect(beforeRelease._tag).toBe("None");
    expect((await Effect.runPromise(Deferred.poll(exclusiveEntered)))._tag).toBe("Some");
  });

  test.each([undefined, false])(
    "warm apply takes exclusive when copy-up serialization is %s",
    async (capability) => {
      const store = await liveStore();
      const modes: Array<string | undefined> = [];
      await Effect.runPromise(
        withPlanVolumeCoordination({
          plan: { ...plan, stores: [{ name: "lando-cache-composer", kind: "cache", scope: "global" }] },
          provider: {
            id: "docker",
            ...(capability === undefined ? {} : { capabilities: { serializesVolumeCopyUp: capability } }),
            locateVolume: ({ store }) =>
              Effect.succeed({
                nativeName: store,
                coordinationKey: coordinationKey(store),
                presence: "present",
              }),
          },
          stateStore: {
            ...store,
            withLock: (key, body, options) =>
              Effect.suspend(() => {
                modes.push(options?.mode);
                return store.withLock(key, body, options);
              }),
          },
          cachePolicy: "apply",
          body: () => Effect.void,
        }),
      );
      expect(modes).toEqual(["exclusive"]);
    },
  );
});

describe("held volume removal", () => {
  const heldPlan = (names: ReadonlyArray<string>): AppPlan =>
    makeAppPlanFixture({
      ...plan,
      stores: plan.stores.filter((store) => names.includes(store.name)),
      primaryService: plan.primaryService,
    });
  const refFor = (name: string): VolumeRef => ({ app: planDataId(plan), store: name, scope: "app" });

  /** Applies a plan through the in-memory provider so every named store exists with a generation. */
  const populated = async (names: ReadonlyArray<string>) => {
    const provider = makeTestRuntimeProvider();
    const tracked = heldPlan(names);
    const applied = await Effect.runPromise(Effect.scoped(provider.apply(tracked, { reconcile: false })));
    const generations = new Map(
      (applied.createdVolumes ?? []).map((fact) => [fact.nativeName, fact.generation]),
    );
    return { provider, tracked, generations };
  };
  const generationOf = (generations: ReadonlyMap<string, string>, name: string): string => {
    const generation = generations.get(name);
    if (generation === undefined) throw new TypeError(`expected a created volume for ${name}`);
    return generation;
  };

  test("deletes a proven volume and runs the body against its absence", async () => {
    // Given a present app volume created with a known generation.
    const { provider, tracked, generations } = await populated(["alpha"]);
    const removed: string[] = [];
    // When the held volume is removed inside lifecycle coordination.
    const observed = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore: await liveStore(),
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
            beforeRemove: () => Effect.void,
            recordRemoval: (ref) => Effect.sync(() => removed.push(ref.store)),
            body: verifyActiveVolumeCoordination(provider).pipe(
              Effect.andThen(coordinatedVolume(tracked, "alpha")),
            ),
          }),
      }),
    );
    // Then the deletion is recorded, the rebinding reports absence, and verification still passes.
    expect(removed).toEqual(["alpha"]);
    expect(observed?.presence).toBe("absent");
    expect((await Effect.runPromise(provider.locateVolume(refFor("alpha")))).presence).toBe("absent");
  });

  test("a delete answered absent withdraws the attempt and settles the receipt under the hold", async () => {
    const { provider: memory, tracked, generations } = await populated(["alpha"]);
    const stateStore = await liveStore();
    const located = await Effect.runPromise(memory.locateVolume(refFor("alpha")));
    if (located.identity === undefined) throw new TypeError("expected a volume identity");
    await Effect.runPromise(
      volumeInitialization(stateStore, located.identity).pipe(
        Effect.flatMap((initialization) => initialization.recordCreation),
      ),
    );
    const recorded: string[] = [];
    const notDeleted: Array<[string, string]> = [];
    const provider = { ...memory, removeVolume: () => Effect.succeed({ outcome: "absent" as const }) };
    const observed = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore,
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
            beforeRemove: () => Effect.void,
            onNotDeleted: (ref, why) =>
              Effect.sync(() => {
                notDeleted.push([ref.store, why]);
              }),
            recordRemoval: (ref) =>
              Effect.sync(() => {
                recorded.push(ref.store);
              }),
            body: coordinatedVolume(tracked, "alpha"),
          }).pipe(Effect.provideService(StateStore, stateStore)),
      }),
    );

    expect(observed?.presence).toBe("absent");
    expect(recorded).toEqual([]);
    expect(notDeleted).toEqual([["alpha", "absent"]]);
    expect(
      await Effect.runPromise(readVolumeInitialization(stateStore, located.identity.coordinationKey)),
    ).toBeNull();
  });

  test("a delete answered changed withdraws the attempt and fails without recording or settling", async () => {
    const { provider: memory, tracked, generations } = await populated(["alpha"]);
    const stateStore = await liveStore();
    const located = await Effect.runPromise(memory.locateVolume(refFor("alpha")));
    if (located.identity === undefined) throw new TypeError("expected a volume identity");
    await Effect.runPromise(
      volumeInitialization(stateStore, located.identity).pipe(
        Effect.flatMap((initialization) => initialization.recordCreation),
      ),
    );
    const recorded: string[] = [];
    const notDeleted: Array<[string, string]> = [];
    const provider = { ...memory, removeVolume: () => Effect.succeed({ outcome: "changed" as const }) };
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore,
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
            beforeRemove: () => Effect.void,
            onNotDeleted: (ref, why) =>
              Effect.sync(() => {
                notDeleted.push([ref.store, why]);
              }),
            recordRemoval: (ref) =>
              Effect.sync(() => {
                recorded.push(ref.store);
              }),
            body: Effect.succeed("unreachable"),
          }).pipe(Effect.provideService(StateStore, stateStore)),
      }).pipe(Effect.result),
    );

    if (result._tag !== "Failure") throw new TypeError("expected the changed delete to refuse");
    expect(result.failure).toMatchObject({
      _tag: "VolumeOperationError",
      store: "alpha",
      message: "Storage of alpha: changed since it was proven.",
    });
    expect(recorded).toEqual([]);
    expect(notDeleted).toEqual([["alpha", "changed"]]);
    expect(
      await Effect.runPromise(readVolumeInitialization(stateStore, located.identity.coordinationKey)),
    ).not.toBeNull();
  });

  test("a delete answered in use withdraws the attempt and fails with the holder names", async () => {
    const { provider: memory, tracked, generations } = await populated(["alpha"]);
    const stateStore = await liveStore();
    const notDeleted: Array<[string, string]> = [];
    const provider = {
      ...memory,
      removeVolume: () =>
        Effect.succeed({
          outcome: "in-use" as const,
          holders: [{ id: "holder-1", name: "blocking-container" }],
        }),
    };
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore,
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
            beforeRemove: () => Effect.void,
            onNotDeleted: (ref, why) =>
              Effect.sync(() => {
                notDeleted.push([ref.store, why]);
              }),
            recordRemoval: () => Effect.die("an in-use delete records no removal"),
            body: Effect.succeed("unreachable"),
          }).pipe(Effect.provideService(StateStore, stateStore)),
      }).pipe(Effect.result),
    );

    if (result._tag !== "Failure") throw new TypeError("expected the in-use delete to refuse");
    expect(result.failure).toMatchObject({
      _tag: "VolumeOperationError",
      operation: "removeVolume",
      store: "alpha",
      inUseBy: ["blocking-container"],
    });
    expect(notDeleted).toEqual([["alpha", "in-use"]]);
  });

  test("rebinds a held volume that is already gone so apply verification passes", async () => {
    // Given a present app volume created with a known generation.
    const { provider, tracked, generations } = await populated(["alpha"]);
    // When the volume disappears on its own before removal is coordinated (no delete is issued).
    const observed = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore: await liveStore(),
        body: () =>
          Effect.gen(function* () {
            yield* provider.removeVolume(refFor("alpha"), generationOf(generations, "alpha"));
            return yield* withHeldVolumesRemoved({
              provider,
              volumes: [],
              absent: [{ ref: refFor("alpha"), ownerRoot: tracked.root }],
              beforeRemove: () => Effect.void,
              recordRemoval: () => Effect.void,
              body: verifyActiveVolumeCoordination(provider).pipe(
                Effect.andThen(coordinatedVolume(tracked, "alpha")),
              ),
            });
          }),
      }),
    );
    // Then the stale present binding is rebound to the absence and the body verifies.
    expect(observed?.presence).toBe("absent");
  });

  test.each(["unreadable", "protected"] as const)(
    "an %s receipt warns without preventing rebinding to absence",
    async (scenario) => {
      const { provider, tracked, generations } = await populated(["alpha"]);
      const stateStore = await liveStore();
      const receiptError = new StateStoreError({
        reason: "io",
        operation: "read",
        path: "volume-initialization",
        message: "Cannot read the old receipt.",
        remediation: "Repair local state permissions.",
      });
      const removed: string[] = [];
      const warnings: string[] = [];
      const current = await Effect.runPromise(provider.locateVolume(refFor("alpha")));
      if (current.identity === undefined) throw new Error("volume must exist before the reset");
      const protectedReceipt = await Effect.runPromise(
        volumeInitialization(stateStore, { ...current.identity, generation: "protected-generation" }),
      );
      if (scenario === "protected")
        expect(await Effect.runPromise(protectedReceipt.recordCreation)).toBe(true);

      const observed = await Effect.runPromise(
        withPlanVolumeCoordination({
          plan: tracked,
          provider,
          stateStore,
          body: () =>
            withHeldVolumesRemoved({
              provider,
              volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
              beforeRemove: () => Effect.void,
              recordRemoval: (ref) => Effect.sync(() => removed.push(ref.store)),
              body: verifyActiveVolumeCoordination(provider).pipe(
                Effect.andThen(coordinatedVolume(tracked, "alpha")),
              ),
            }).pipe(
              Effect.provideService(StateStore, {
                ...stateStore,
                open: (spec) =>
                  scenario === "unreadable" && spec.namespace === "volume-initialization"
                    ? Effect.fail(receiptError)
                    : stateStore.open(spec),
              }),
            ),
        }).pipe(
          Effect.provideService(
            EventService,
            EventService.of({
              publish: (event) =>
                Effect.sync(() => {
                  if (Schema.is(MessageWarnEvent)(event)) warnings.push(event.body);
                }),
              subscribe: () => Stream.never,
              subscribeQueue: Effect.never,
              subscribeWithHistory: () => Effect.never,
              waitFor: () => Effect.never,
              waitForAny: () => Effect.never,
              query: () => Effect.succeed([]),
            }),
          ),
        ),
      );

      expect(removed).toEqual(["alpha"]);
      expect(observed?.presence).toBe("absent");
      expect(warnings).toEqual([expect.stringContaining("alpha")]);
      if (scenario === "protected")
        expect((await Effect.runPromise(protectedReceipt.read))?.identity.generation).toBe(
          "protected-generation",
        );
    },
  );

  test("rebinds a volume that disappears before delete dispatch without recording a deletion", async () => {
    const { provider, tracked, generations } = await populated(["alpha"]);
    const ref = refFor("alpha");
    const generation = generationOf(generations, ref.store);
    const attempts: string[] = [];
    const stateStore = await liveStore();
    const located = await Effect.runPromise(provider.locateVolume(ref));
    const identity = located.identity;
    if (identity === undefined) throw new TypeError("expected a present volume identity");
    await Effect.runPromise(
      volumeInitialization(stateStore, identity).pipe(
        Effect.flatMap((initialization) => initialization.recordCreation),
      ),
    );
    const observed = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore,
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref, generation }],
            beforeRemove: () => provider.removeVolume(ref, generation).pipe(Effect.orDie),
            onAttempt: () =>
              Effect.sync(() => {
                attempts.push(ref.store);
              }),
            recordRemoval: () => Effect.die(new Error("The reset did not remove this volume.")),
            body: verifyActiveVolumeCoordination(provider).pipe(
              Effect.andThen(coordinatedVolume(tracked, ref.store)),
            ),
          }),
      }).pipe(Effect.provideService(StateStore, stateStore)),
    );
    expect(observed?.presence).toBe("absent");
    expect(attempts).toEqual([]);
    expect(
      await Effect.runPromise(readVolumeInitialization(stateStore, identity.coordinationKey)),
    ).toBeNull();
  });

  test("refuses a volume whose generation changed and deletes nothing", async () => {
    // Given two present volumes, the first of which is replaced before removal begins.
    const { provider, tracked, generations } = await populated(["alpha", "zeta"]);
    const stale = generationOf(generations, "zeta");
    const removed: string[] = [];
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore: await liveStore(),
        body: () =>
          Effect.gen(function* () {
            yield* provider.removeVolume(refFor("zeta"), stale);
            yield* Effect.scoped(provider.apply(tracked, { reconcile: false }));
            return yield* withHeldVolumesRemoved({
              provider,
              volumes: [
                { ref: refFor("alpha"), generation: generationOf(generations, "alpha") },
                { ref: refFor("zeta"), generation: stale },
              ],
              beforeRemove: () => Effect.void,
              recordRemoval: (ref) => Effect.sync(() => removed.push(ref.store)),
              body: Effect.succeed("unreachable"),
            });
          }),
      }).pipe(Effect.result),
    );
    // Then the whole removal refuses before deleting the first store.
    if (result._tag !== "Failure") throw new TypeError("expected the removal to refuse");
    expect(result.failure).toMatchObject({ _tag: "VolumeOperationError", store: "zeta" });
    expect(result.failure.message).toContain("changed since it was proven");
    expect(removed).toEqual([]);
    expect((await Effect.runPromise(provider.locateVolume(refFor("alpha")))).presence).toBe("present");
  });

  test("a volume that moves after an earlier deletion advises inspection, not a retry", async () => {
    // Given two proven volumes, the second of which moves once the first is deleted.
    const { provider: memory, tracked, generations } = await populated(["alpha", "zeta"]);
    let alphaRemoved = false;
    const provider = {
      ...memory,
      removeVolume: (ref: VolumeRef, generation: string) =>
        memory.removeVolume(ref, generation).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              alphaRemoved ||= ref.store === "alpha";
            }),
          ),
        ),
      locateVolume: (ref: VolumeRef) =>
        memory
          .locateVolume(ref)
          .pipe(
            Effect.map((located) =>
              alphaRemoved && ref.store === "zeta"
                ? { ...located, coordinationKey: coordinationKey("moved"), nativeName: "moved" }
                : located,
            ),
          ),
    };
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore: await liveStore(),
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [
              { ref: refFor("alpha"), generation: generationOf(generations, "alpha") },
              { ref: refFor("zeta"), generation: generationOf(generations, "zeta") },
            ],
            beforeRemove: () => Effect.void,
            recordRemoval: () => Effect.void,
            body: Effect.succeed("unreachable"),
          }),
      }).pipe(Effect.result),
    );
    // Then the refusal names the moved store without inviting a repeat of the deletion.
    if (result._tag !== "Failure") throw new TypeError("expected the moved volume to refuse");
    expect(result.failure).toMatchObject({ _tag: "VolumeOperationError", store: "zeta" });
    expect(result.failure.message).toContain("physical coordination key");
    expect(result.failure.remediation).not.toMatch(/retry/iu);
    expect(alphaRemoved).toBe(true);
  });

  test("requires an exclusive physical-volume hold", async () => {
    // Given a present global cache coordinated with a shared hold for apply.
    const store = await liveStore();
    const nativeName = "lando-cache-composer";
    const key = coordinationKey(nativeName);
    const cache = { name: "composer", scope: "global" as const, kind: "cache" as const, key: "composer" };
    const cachePlan = { ...plan, stores: [cache] };
    const locator = {
      coordinationKey: key,
      nativeName,
      presence: "present" as const,
      identity: {
        coordinationKey: key,
        nativeName,
        generation: "gen-1",
        ownerRoot: AbsolutePath.make("/global"),
        origin: "created" as const,
      },
    };
    const removes: string[] = [];
    const provider = {
      id: "test",
      capabilities: { serializesVolumeCopyUp: true },
      locateVolume: () => Effect.succeed(locator),
      removeVolume: (ref: VolumeRef, generation: string) =>
        Effect.sync(() => {
          removes.push(`${ref.store}@${generation}`);
          return { outcome: "removed" as const };
        }),
    };
    // When removal is requested under that shared hold.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: cachePlan,
        cachePolicy: "apply",
        provider,
        stateStore: store,
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [
              { ref: { app: planDataId(plan), store: "composer", scope: "global" }, generation: "gen-1" },
            ],
            beforeRemove: () => Effect.void,
            recordRemoval: () => Effect.void,
            body: Effect.succeed("unreachable"),
          }),
      }).pipe(Effect.result),
    );
    // Then it refuses before calling the provider.
    if (result._tag !== "Failure") throw new TypeError("expected the removal to refuse");
    expect(result.failure.message).toContain("held exclusively");
    expect(removes).toEqual([]);
  });

  test("records each delete before an interruption is delivered", async () => {
    // Given a delete whose removal hook is still running when the caller interrupts.
    const { provider, tracked, generations } = await populated(["alpha"]);
    const started = await Effect.runPromise(Deferred.make<void>());
    const release = await Effect.runPromise(Deferred.make<void>());
    const bodyRan = await Effect.runPromise(Ref.make(false));
    const finished = await Effect.runPromise(Ref.make(false));
    const removed: string[] = [];
    const fiber = Effect.runFork(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore: await liveStore(),
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
            beforeRemove: () => Effect.void,
            recordRemoval: (ref) =>
              Effect.gen(function* () {
                removed.push(ref.store);
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                yield* Ref.set(finished, true);
              }),
            body: Ref.set(bodyRan, true),
          }),
      }),
    );
    // When the interrupt arrives after the provider call returned.
    await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout("2 seconds")));
    const interrupting = Effect.runFork(Fiber.interrupt(fiber));
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(interrupting).pipe(Effect.timeout("2 seconds")));
    // Then the deletion and its hook completed and the still-unstarted body never ran.
    expect(removed).toEqual(["alpha"]);
    expect(await Effect.runPromise(Ref.get(finished))).toBe(true);
    expect(await Effect.runPromise(Ref.get(bodyRan))).toBe(false);
    expect((await Effect.runPromise(provider.locateVolume(refFor("alpha")))).presence).toBe("absent");
  });

  test("interrupts a blocked receipt-retirement warning after recording the deletion", async () => {
    const { provider, tracked, generations } = await populated(["alpha"]);
    const stateStore = await liveStore();
    const { identity } = await Effect.runPromise(provider.locateVolume(refFor("alpha")));
    if (!identity) throw new TypeError("Expected a present volume.");
    const protectedReceipt = await Effect.runPromise(
      volumeInitialization(stateStore, { ...identity, generation: "protected-generation" }),
    );
    expect(await Effect.runPromise(protectedReceipt.recordCreation)).toBe(true);
    const observing = await Effect.runPromise(Deferred.make<void>());
    const recorded: string[] = [];
    const fiber = Effect.runFork(
      withPlanVolumeCoordination({
        plan: tracked,
        provider,
        stateStore,
        body: () =>
          withHeldVolumesRemoved({
            provider,
            volumes: [{ ref: refFor("alpha"), generation: generationOf(generations, "alpha") }],
            beforeRemove: () => Effect.void,
            recordRemoval: (ref) =>
              Effect.sync(() => {
                recorded.push(ref.store);
              }),
            body: Effect.die(new Error("observing the removal has not completed")),
          }),
      }).pipe(
        Effect.provideService(EventService, {
          publish: (event) =>
            Schema.is(MessageWarnEvent)(event)
              ? Deferred.succeed(observing, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          subscribe: () => Stream.never,
          subscribeQueue: Effect.never,
          subscribeWithHistory: () => Effect.never,
          waitFor: () => Effect.never,
          waitForAny: () => Effect.never,
          query: () => Effect.succeed([]),
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(observing).pipe(Effect.timeout("2 seconds")));
    const exit = await Effect.runPromise(
      Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)), Effect.timeout("2 seconds")),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(recorded).toEqual(["alpha"]);
    expect((await Effect.runPromise(protectedReceipt.read))?.identity.generation).toBe(
      "protected-generation",
    );
    expect((await Effect.runPromise(provider.locateVolume(refFor("alpha")))).presence).toBe("absent");
  });

  test("a later store's failure keeps earlier deletions recorded", async () => {
    // Given two proven volumes whose second delete fails.
    const { provider, tracked, generations } = await populated(["alpha", "zeta"]);
    const removes: string[] = [];
    const failing = {
      ...provider,
      removeVolume: (ref: VolumeRef, generation: string) =>
        ref.store === "zeta"
          ? Effect.fail(
              new VolumeOperationError({
                providerId: "test",
                operation: "removeVolume",
                store: "zeta",
                message: "Synthetic delete failure.",
                remediation: "Retry.",
              }),
            )
          : provider
              .removeVolume(ref, generation)
              .pipe(Effect.tap(() => Effect.sync(() => removes.push(ref.store)))),
    };
    const removed: string[] = [];
    // When the first store is deleted and the second refuses.
    const result = await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: tracked,
        provider: failing,
        stateStore: await liveStore(),
        body: () =>
          withHeldVolumesRemoved({
            provider: failing,
            volumes: [
              { ref: refFor("alpha"), generation: generationOf(generations, "alpha") },
              { ref: refFor("zeta"), generation: generationOf(generations, "zeta") },
            ],
            beforeRemove: () => Effect.void,
            recordRemoval: (ref) => Effect.sync(() => removed.push(ref.store)),
            body: Effect.succeed("unreachable"),
          }),
      }).pipe(Effect.result),
    );
    // Then the first deletion stands and the failure carries its own tag.
    if (result._tag !== "Failure") throw new TypeError("expected the second delete to fail");
    expect(result.failure).toMatchObject({ _tag: "VolumeOperationError", store: "zeta" });
    expect(removes).toEqual(["alpha"]);
    expect(removed).toEqual(["alpha"]);
    expect((await Effect.runPromise(provider.locateVolume(refFor("alpha")))).presence).toBe("absent");
    expect((await Effect.runPromise(provider.locateVolume(refFor("zeta")))).presence).toBe("present");
  });

  test("holds an exclusive lock on a present global cache whose root initialization is still pending", async () => {
    const store = await liveStore();
    const nativeName = "lando-cache-node-packages";
    const key = coordinationKey(nativeName);
    const cacheIdentity = {
      coordinationKey: key,
      nativeName,
      generation: "gen-pending",
      ownerRoot: AbsolutePath.make("/.lando/global-cache"),
      origin: "created" as const,
    };
    const handle = await Effect.runPromise(volumeInitialization(store, cacheIdentity));
    await Effect.runPromise(handle.recordCreation);

    const cachePlan = {
      ...plan,
      stores: [{ name: nativeName, kind: "cache" as const, scope: "global" as const, key: "node-packages" }],
    };
    const modes: Array<string | undefined> = [];
    const stateStore: StateStoreShape = {
      ...store,
      withLock: (lockKey, body, options) =>
        Effect.sync(() => {
          if (lockKey === physicalVolumeLockKey(key)) modes.push(options?.mode);
        }).pipe(Effect.andThen(store.withLock(lockKey, body, options))),
    };
    const provider = {
      id: "podman",
      capabilities: { serializesVolumeCopyUp: true },
      locateVolume: () =>
        Effect.succeed({
          nativeName,
          coordinationKey: key,
          presence: "present" as const,
          identity: cacheIdentity,
        }),
    };

    // Pending root initialization forces exclusive mode even though the cache volume is already present.
    await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: cachePlan,
        provider,
        stateStore,
        cachePolicy: "apply",
        body: () =>
          Effect.gen(function* () {
            yield* handle.beginRoot;
            yield* handle.finishRoot;
          }),
      }),
    );

    // Once root initialization settles, subsequent applies share the cache lock.
    await Effect.runPromise(
      withPlanVolumeCoordination({
        plan: cachePlan,
        provider,
        stateStore,
        cachePolicy: "apply",
        body: () => Effect.void,
      }),
    );

    expect(modes).toEqual(["exclusive", "shared"]);
  });
});
