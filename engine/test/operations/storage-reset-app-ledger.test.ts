import { expect, test } from "bun:test";
import {
  failureOutcomeFromCause,
  storageResetStartRemediation,
  taggedErrorJson,
} from "@lando/sdk/command-result";
import { EventError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { type AppPlan, PortablePath, ServiceName } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { RECREATED_DATA_VOLUME_CODE } from "../../src/lifecycle/recreated-volumes.ts";
import { appLockTarget, withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { withIncompleteStartNotice } from "../../src/operations/start-incomplete-notice.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import {
  database,
  db,
  dbStore,
  desired,
  fixture,
  prerequisite,
  queue,
  resetDb,
  resetProvider,
  volume,
  volumeMount,
  webStore,
} from "./storage-reset-app-support.ts";

test.each([false, true])(
  "only a sole holder refusal clears the pending reset delete (cleanup defect: %s)",
  async (cleanupDefect) => {
    const provider = resetProvider();
    const holder = { id: "race", name: "foreign-reader" };
    const app = fixture({
      provider,
      harness: {
        providerOverrides: {
          removeVolume: (ref, generation) => {
            const remove = provider
              .mountForeignVolume(ref, holder, PortablePath.make("/data"))
              .pipe(Effect.andThen(provider.removeVolume(ref, generation)));
            return cleanupDefect ? remove.pipe(Effect.ensuring(Effect.die("cleanup failed"))) : remove;
          },
        },
      },
    });
    await app.seed();
    const previous = await app.generation(dbStore);

    const exit = await Effect.runPromiseExit(
      resetAppStorage(resetDb, app.target).pipe(Effect.provide(app.layer)),
    );

    if (Exit.isSuccess(exit)) throw new Error("expected the late holder to prevent deleting the volume");
    const outcome = failureOutcomeFromCause(exit.cause);
    const error = taggedErrorJson(outcome.error);
    if (cleanupDefect) {
      expect(error).toMatchObject({ _tag: "LandoInternalError", message: "cleanup failed" });
    } else {
      expect(error).toMatchObject({ _tag: "VolumeOperationError", inUseBy: [holder.name] });
      expect(error.remediation).toContain(holder.name);
      expect(error.remediation).toContain("`lando start`");
    }
    expect(outcome.failureContext).toEqual({
      storageDeleted: [],
      storageCreated: [],
      storageDeleteUnconfirmed: cleanupDefect ? [dbStore] : [],
    });
    expect(await app.generation(dbStore)).toBe(previous);
    expect(app.appliedWithReconcile).toEqual([]);
  },
);

test.each(["fiber", "signal"] as const)(
  "an unanswered delete interrupted by %s is reported as possibly deleted",
  async (source) => {
    const dispatched = await Effect.runPromise(Deferred.make<void>());
    const controller = new AbortController();
    const warnings = makeCommandWarnings({ failureNotices: true });
    const app = fixture({
      harness: {
        providerOverrides: {
          removeVolume: () => Deferred.succeed(dispatched, undefined).pipe(Effect.andThen(Effect.never)),
        },
      },
    });
    await app.seed();

    const fiber = Effect.runFork(
      withIncompleteStartNotice(resetAppStorage({ ...resetDb, signal: controller.signal }, app.target), {
        verb: "storage:reset",
        services: [db],
      }).pipe(
        Effect.provide(app.layer),
        Effect.provideService(CommandWarnings, CommandWarnings.of(warnings)),
      ),
    );
    await Effect.runPromise(Deferred.await(dispatched).pipe(Effect.timeout("2 seconds")));
    if (source === "signal") controller.abort();
    else await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeout("2 seconds"))).finally(() =>
      Effect.runPromise(Fiber.interrupt(fiber)),
    );

    if (Exit.isSuccess(exit)) throw new Error("expected the interrupted delete to fail");
    expect(failureOutcomeFromCause(exit.cause).failureContext).toEqual({
      storageDeleted: [],
      storageCreated: [],
      storageDeleteUnconfirmed: [dbStore],
    });
    const notices = await Effect.runPromise(warnings.failureNotices);
    expect(notices).toEqual([expect.stringContaining("`lando start`")]);
    expect(notices[0]).toContain(dbStore);
    expect(notices[0]).not.toContain("`lando storage:reset");
  },
);

test("an aborted reset fails only the reset, so its caller keeps running", async () => {
  const dispatched = await Effect.runPromise(Deferred.make<void>());
  const controller = new AbortController();
  const app = fixture({
    harness: {
      providerOverrides: {
        removeVolume: () => Deferred.succeed(dispatched, undefined).pipe(Effect.andThen(Effect.never)),
      },
    },
  });
  await app.seed();

  const fiber = Effect.runFork(
    Effect.exit(resetAppStorage({ ...resetDb, signal: controller.signal }, app.target)).pipe(
      Effect.flatMap((exit) => Effect.yieldNow.pipe(Effect.as(exit))),
      Effect.provide(app.layer),
    ),
  );
  await Effect.runPromise(Deferred.await(dispatched).pipe(Effect.timeout("2 seconds")));
  controller.abort();
  const outer = await Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeout("2 seconds")));

  if (Exit.isFailure(outer)) throw new Error("the caller was interrupted along with the reset");
  if (Exit.isSuccess(outer.value)) throw new Error("expected the aborted reset to fail");
  expect(failureOutcomeFromCause(outer.value.cause).failureContext).toEqual({
    storageDeleted: [],
    storageCreated: [],
    storageDeleteUnconfirmed: [dbStore],
  });
});

test("aborting a reset waiting for its app lock leaves the existing volume and container intact", async () => {
  const waiting = Deferred.makeUnsafe<void>();
  const app = fixture({
    harness: {
      onPublish: (event) =>
        event._tag === "lock.wait" && event.subject === "app"
          ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid)
          : Effect.void,
    },
  });
  await app.seed();
  const before = await app.resources();
  const controller = new AbortController();
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const locked = yield* Deferred.make<void>();
      const holder = yield* withAppMutationLock(
        appLockTarget(app.target.plan),
        Deferred.succeed(locked, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const reset = yield* resetAppStorage({ ...resetDb, signal: controller.signal }, app.target).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(waiting);
      controller.abort();
      const outcome = yield* Fiber.await(reset);
      yield* Fiber.interrupt(holder);
      return outcome;
    }).pipe(Effect.provide(app.layer), Effect.timeout("5 seconds")),
  );
  if (Exit.isSuccess(exit)) throw new TypeError("An aborted reset must not succeed.");
  expect(failureOutcomeFromCause(exit.cause).kind).toBe("none");
  expect(await app.resources()).toEqual(before);
});

test("a later generation change after one delete advises only inspection and ordinary start", async () => {
  const provider = resetProvider();
  const wanted: AppPlan = makeAppPlanFixture({
    ...desired,
    services: {
      ...desired.services,
      [db]: makeServicePlanFixture({
        ...database,
        mounts: [...database.mounts, volumeMount(webStore, "/extra")],
      }),
    },
    primaryService: desired.primaryService,
  });
  const app = fixture({
    wanted,
    provider,
    harness: {
      providerOverrides: {
        removeVolume: (ref, generation) =>
          provider.removeVolume(ref, generation).pipe(
            Effect.tap(() =>
              ref.store === dbStore
                ? Effect.gen(function* () {
                    const next = yield* provider.locateVolume(volume(webStore));
                    if (next.identity === undefined) throw new TypeError("Expected the second volume.");
                    yield* provider.removeVolume(volume(webStore), next.identity.generation);
                    yield* Effect.scoped(
                      provider.apply(
                        {
                          ...desired,
                          services: Object.fromEntries(
                            Object.entries(desired.services).filter(([name]) => name === "web"),
                          ),
                          stores: desired.stores.filter(({ name }) => name === webStore),
                        },
                        { reconcile: false },
                      ),
                    ).pipe(Effect.orDie);
                  })
                : Effect.void,
            ),
          ),
      },
    },
  });
  await app.seed();
  const exit = await Effect.runPromiseExit(
    resetAppStorage(
      {
        services: [db, ServiceName.make("web")],
        scope: { kind: "targets", targets: ["/var/lib/mysql", "/extra"] },
      },
      app.target,
    ).pipe(Effect.provide(app.layer)),
  );
  if (Exit.isSuccess(exit)) throw new TypeError("Expected the later delete to refuse.");
  const outcome = failureOutcomeFromCause(exit.cause);
  const error = taggedErrorJson(outcome.error);
  expect(error).toMatchObject({ _tag: "VolumeOperationError", store: webStore });
  expect(error.remediation).toContain("Inspect the current volume");
  expect(error.remediation).toContain(storageResetStartRemediation);
  expect(error.remediation).not.toMatch(/retry.{0,40}reset/iu);
  expect(outcome.failureContext?.storageDeleted).toEqual([dbStore]);
});

test("a delete that answers absent retires the receipt and reports previous absent", async () => {
  const provider = resetProvider();
  const app = fixture({
    provider,
    harness: {
      providerOverrides: {
        removeVolume: (ref, generation) =>
          provider.removeVolume(ref, generation).pipe(Effect.as({ outcome: "absent" as const })),
      },
    },
  });
  await app.seed();
  const located = await Effect.runPromise(provider.locateVolume(volume(dbStore)));
  const identity = located.identity;
  if (identity === undefined) throw new TypeError("Expected the seeded database volume.");
  const readReceipt = () =>
    Effect.gen(function* () {
      const store = yield* StateStore;
      return yield* readVolumeInitialization(store, identity.coordinationKey);
    }).pipe(Effect.provide(app.layer));
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* StateStore;
      const initialization = yield* volumeInitialization(store, identity);
      yield* initialization.recordCreation;
    }).pipe(Effect.provide(app.layer)),
  );

  const result = await Effect.runPromise(
    resetAppStorage(resetDb, app.target).pipe(Effect.provide(app.layer)),
  );

  expect(result.storage.reset).toEqual([expect.objectContaining({ store: dbStore, previous: "absent" })]);
  const remaining = await Effect.runPromise(readReceipt());
  expect(remaining?.identity.generation).not.toBe(identity.generation);
});

test("a later failure after an absent delete does not report it as unconfirmed", async () => {
  const provider = resetProvider();
  const failure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "apply",
    message: "Apply failed after the delete.",
    remediation: "Retry the start.",
  });
  const app = fixture({
    provider,
    harness: {
      apply: () => Effect.fail(failure),
      providerOverrides: {
        removeVolume: (ref, generation) =>
          provider.removeVolume(ref, generation).pipe(Effect.as({ outcome: "absent" as const })),
      },
    },
  });
  await app.seed();
  const located = await Effect.runPromise(provider.locateVolume(volume(dbStore)));
  const identity = located.identity;
  if (identity === undefined) throw new TypeError("Expected the seeded database volume.");
  const readReceipt = () =>
    Effect.gen(function* () {
      const store = yield* StateStore;
      return yield* readVolumeInitialization(store, identity.coordinationKey);
    }).pipe(Effect.provide(app.layer));
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* StateStore;
      const initialization = yield* volumeInitialization(store, identity);
      yield* initialization.recordCreation;
    }).pipe(Effect.provide(app.layer)),
  );

  const exit = await Effect.runPromiseExit(
    resetAppStorage(resetDb, app.target).pipe(Effect.provide(app.layer)),
  );

  if (Exit.isSuccess(exit)) throw new TypeError("Expected the apply failure.");
  const outcome = failureOutcomeFromCause(exit.cause);
  expect(outcome.failureContext?.storageDeleteUnconfirmed ?? []).not.toContain(dbStore);
  expect(await Effect.runPromise(readReceipt())).toBeNull();
});

test("a delete error retains its repair guidance but adds ordinary start recovery", async () => {
  const failure = new VolumeOperationError({
    providerId: desired.provider,
    operation: "removeVolume",
    store: dbStore,
    message: "Runtime did not confirm deletion.",
    remediation: "Run `lando doctor` to check the container runtime.",
  });
  const app = fixture({ harness: { providerOverrides: { removeVolume: () => Effect.fail(failure) } } });
  await app.seed();

  const exit = await Effect.runPromiseExit(
    resetAppStorage(resetDb, app.target).pipe(Effect.provide(app.layer)),
  );

  if (Exit.isSuccess(exit)) throw new Error("expected delete to fail");
  const outcome = failureOutcomeFromCause(exit.cause);
  const error = taggedErrorJson(outcome.error);
  expect(error._tag).toBe("VolumeOperationError");
  expect(error.remediation).toContain(failure.remediation);
  expect(error.remediation).toContain(storageResetStartRemediation);
  expect(outcome.failureContext?.storageDeleteUnconfirmed).toEqual([dbStore]);
});

test.each(["readiness", "post-start", "creation receipt"] as const)(
  "a %s failure after apply reports both removed and created storage",
  async (stage) => {
    const provider = resetProvider();
    let applying = false;
    const app = fixture({
      provider,
      harness: {
        onPublish: (event) =>
          stage === "post-start" && event._tag === "post-start"
            ? Effect.fail(
                new EventError({
                  event: event._tag,
                  message: "Could not publish start completion.",
                  remediation: "Check the event subscriber.",
                }),
              )
            : Effect.void,
        apply: (plan, options) => {
          applying = true;
          return provider.apply(plan, options);
        },
        inspect: (target) =>
          provider.inspect(target).pipe(
            Effect.map((row) => {
              if (stage !== "readiness" || !applying || row.service !== db || row.status !== "running")
                return row;
              const {
                health: _health,
                healthCheckedAt: _healthCheckedAt,
                parked: _parked,
                ...observed
              } = row;
              return { ...observed, status: "exited" as const, exitCode: 17 };
            }),
          ),
        locateVolume: (ref) =>
          provider
            .locateVolume(ref)
            .pipe(
              Effect.map((locator) =>
                stage === "creation receipt" &&
                applying &&
                ref.store === dbStore &&
                locator.identity !== undefined
                  ? { ...locator, identity: { ...locator.identity, generation: "replaced-generation" } }
                  : locator,
              ),
            ),
      },
    });
    await app.seed();
    const oldGeneration = await app.generation(dbStore);

    const exit = await Effect.runPromiseExit(
      resetAppStorage(resetDb, app.target).pipe(Effect.provide(app.layer)),
    );

    if (Exit.isSuccess(exit)) throw new Error(`expected ${stage} to fail`);
    const outcome = failureOutcomeFromCause(exit.cause);
    const expected = {
      readiness: "ServiceNotReadyError",
      "post-start": "EventError",
      "creation receipt": "ProviderInternalError",
    };
    expect(taggedErrorJson(outcome.error)._tag).toBe(expected[stage]);
    if (stage === "creation receipt")
      expect(taggedErrorJson(outcome.error)).toMatchObject({ operation: "record-volume-creation" });
    expect(outcome.failureContext).toEqual({
      storageDeleted: [dbStore],
      storageCreated: [dbStore],
      storageDeleteUnconfirmed: [],
    });
    expect(await app.generation(dbStore)).not.toBe(oldGeneration);
  },
);

test("a reset warns about recreated kept storage, not the reset store even when its mount moved", async () => {
  const provider = resetProvider();
  const kept = "shared-missing";
  const shared = volumeMount(kept, "/shared");
  const prior: AppPlan = makeAppPlanFixture({
    ...desired,
    services: {
      ...desired.services,
      [db]: makeServicePlanFixture({ ...database, mounts: [...database.mounts, shared] }),
      [queue]: makeServicePlanFixture({ ...prerequisite, mounts: [...prerequisite.mounts, shared] }),
    },
    stores: [...desired.stores, { name: kept, kind: "data", scope: "service" }],
    primaryService: desired.primaryService,
  });
  const wanted: AppPlan = makeAppPlanFixture({
    ...prior,
    services: {
      ...prior.services,
      [db]: makeServicePlanFixture({ ...database, mounts: [volumeMount(dbStore, "/new-db"), shared] }),
    },
    primaryService: prior.primaryService,
  });
  const app = fixture({ wanted, prior, provider });
  await Effect.runPromise(Effect.scoped(provider.apply(desired, { reconcile: false })));
  expect(await app.generation(kept)).toBeUndefined();
  const warnings = makeCommandWarnings();

  const result = await Effect.runPromise(
    resetAppStorage(resetDb, app.target).pipe(
      Effect.provide(app.layer),
      Effect.provideService(CommandWarnings, CommandWarnings.of(warnings)),
    ),
  );

  expect(result.storage.reset).toEqual([
    expect.objectContaining({ store: dbStore, previous: "removed", fresh: "created" }),
  ]);
  expect(await app.generation(kept)).toBeString();
  expect(
    (await Effect.runPromise(warnings.list)).filter(({ code }) => code === RECREATED_DATA_VOLUME_CODE),
  ).toEqual([expect.objectContaining({ context: expect.objectContaining({ volume: kept }) })]);
});
