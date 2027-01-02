import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { AGENT_SESSION_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { makeLandoPaths } from "@lando/paths";
import type { PruneStorageOptions, StoragePruneResult } from "@lando/sdk/app";
import {
  failureOutcomeFromCause,
  normalizeDefect,
  storagePruneRetryRemediation,
  storageWorkRecovery,
  taggedErrorJson,
} from "@lando/sdk/command-result";
import { LandoInternalError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type DataStorePlan,
  ProviderId,
  StoragePruneResult as StoragePruneResultSchema,
} from "@lando/sdk/schema";
import { AppPlanner, PathsService, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { listAppStorage } from "../../src/operations/storage-list.ts";
import { previewStoragePrune, pruneAppStorage } from "../../src/operations/storage-prune.ts";
import { layerDefault } from "../../src/services/landofile-live.ts";
import { beforeBatch, interruptManagedFileBatch } from "../services/interrupted-managed-file-batch.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { target as acceleratedTarget, recoveryHarness } from "./accelerated-start-recovery-support.ts";
import { web } from "./start-progress-topology-support.ts";
import {
  dbStore,
  desired,
  fixture,
  queueStore,
  resetProvider,
  volume,
  volumeMount,
  webStore,
} from "./storage-reset-app-support.ts";

const without = (...names: readonly string[]): AppPlan =>
  makeAppPlanFixture({
    ...desired,
    stores: desired.stores.filter(({ name }) => !names.includes(name)),
    primaryService: desired.primaryService,
  });

const pruneFixture = (options: Parameters<typeof fixture>[0] = {}) => {
  const provider = options.provider ?? resetProvider();
  const prior = options.prior ?? desired;
  const f = fixture({
    ...options,
    provider,
    prior,
    wanted: options.wanted ?? without(dbStore, queueStore),
    harness: { listVolumes: provider.listVolumes, ...options.harness },
  });
  /** Seeds every prior store, then removes the containers so nothing holds them. */
  const seedUnheld = async () => {
    await f.seed();
    await Effect.runPromise(
      Effect.scoped(
        provider.bringDown({ app: desired.id, plan: prior }, { containers: "remove", volumes: false }),
      ),
    );
  };
  const preview = previewStoragePrune(f.target).pipe(Effect.provide(f.layer));
  const approve = listAppStorage(f.target).pipe(
    Effect.provide(f.layer),
    Effect.map(({ unused }) => {
      if (!unused.observed) throw new TypeError(unused.reason);
      return unused.volumes.flatMap(({ approval }) => (approval === undefined ? [] : [approval]));
    }),
  );
  const prune = (request?: PruneStorageOptions) =>
    pruneAppStorage(request, f.target).pipe(Effect.provide(f.layer));
  return { ...f, seedUnheld, preview, approve, prune };
};

test.each(["missing", "replaced"] as const)(
  "an approved prune keeps identical volume generations when the Podman marker is %s",
  async (scenario) => {
    const endpoint = "unix:///podman.sock";
    const marker = podmanStorage(endpoint).identity;
    let current: typeof marker | undefined = marker;
    const app = pruneFixture({
      prior: { ...desired, ...{ engineIdentity: marker } },
      harness: {
        providerOverrides: {
          engineIdentity: marker,
          readEngineIdentity: Effect.sync(() => current),
        },
      },
    });
    await app.seedUnheld();
    const approved = await Effect.runPromise(app.approve);
    expect(approved).toHaveLength(2);
    const before = await app.generations();
    current = scenario === "missing" ? undefined : podmanStorage(endpoint, true).identity;

    const result = await Effect.runPromise(Effect.result(app.prune({ approved })));

    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "AppPlacementError" } });
    expect(await app.generations()).toEqual(before);
  },
);

test("removes only unused volumes of this app root and keeps planned and agent relay generations", async () => {
  // Global stores and shared caches never carry this app's owner selector; the matcher's own
  // tests own that exclusion, and the in-memory provider does not create them for an app.
  const extra: readonly DataStorePlan[] = [
    { name: "agent-relay", scope: "service", kind: "data" },
    { name: "other-root", scope: "service", kind: "data" },
  ];
  const prior: AppPlan = makeAppPlanFixture({
    ...desired,
    services: {
      ...desired.services,
      [web.name]: makeServicePlanFixture({
        ...web,
        mounts: [volumeMount(webStore, "/data"), ...extra.map(({ name }) => volumeMount(name, `/${name}`))],
      }),
    },
    stores: [...desired.stores, ...extra],
    primaryService: desired.primaryService,
  });
  const provider = makeTestRuntimeProvider({
    volumeLabels: (app, store, generation) => ({
      ...volumeCreationLabels(
        store.name === "other-root"
          ? {
              id: app.id,
              provider: app.provider,
              extensions: app.extensions,
              root: AbsolutePath.make("/elsewhere"),
            }
          : app,
        store,
      ),
      [VOLUME_INSTANCE_LABEL]: generation,
      ...(store.name === "agent-relay" ? { [AGENT_SESSION_LABEL]: "relay" } : {}),
    }),
  });
  const f = pruneFixture({ provider, prior });
  await f.seedUnheld();
  const kept = [webStore, ...extra.map(({ name }) => name)];
  const keptGenerations = () =>
    Effect.runPromise(provider.listVolumes({})).then((volumes) =>
      kept.map((store) => volumes.find(({ ref }) => ref.store === store)?.identity?.generation),
    );
  const before = await keptGenerations();
  expect(before).toEqual(kept.map(() => expect.any(String)));

  const result = await Effect.runPromise(f.prune());

  expect(result.removed.map(({ store }) => store).sort()).toEqual([dbStore, queueStore]);
  expect(result.skipped).toEqual([]);
  expect(await keptGenerations()).toEqual(before);
  expect(await Promise.all([f.generation(dbStore), f.generation(queueStore)])).toEqual([
    undefined,
    undefined,
  ]);
});

test("keeps a held unused volume and names its holder", async () => {
  const f = pruneFixture({ wanted: without(queueStore) });
  await f.seed();
  const prior = await f.generation(queueStore);
  expect(await Effect.runPromise(f.prune())).toMatchObject({
    removed: [],
    skipped: [{ store: queueStore, reason: "held", holders: [expect.any(String)], heldBy: "app" }],
  });
  expect(await f.generation(queueStore)).toBe(prior);
});

test.each<{
  readonly live: readonly string[];
  readonly removed: readonly string[];
  readonly skipped: StoragePruneResult["skipped"];
}>([
  { live: [], removed: [queueStore], skipped: [] },
  {
    live: ["lando-helper-live"],
    removed: [],
    skipped: [{ store: queueStore, scope: "service", reason: "helpers", holders: ["lando-helper-live"] }],
  },
])(
  "a volume held only by Lando data helpers is offered and pruned once they are proven stale (live: $live)",
  async ({ live, removed, skipped }) => {
    let helpers = ["lando-helper-stale", ...live];
    const f = pruneFixture({
      wanted: without(queueStore),
      harness: {
        providerOverrides: {
          volumeHolders: (ref, options) =>
            Effect.sync(() => {
              if (ref.store !== queueStore) return [];
              if (options?.reclaimStaleHelpers === true)
                helpers = helpers.filter((name) => live.includes(name));
              return helpers.map((name) => ({ id: name, name, helper: true as const }));
            }),
        },
      },
    });
    await f.seedUnheld();
    const preview = await Effect.runPromise(f.preview);
    expect(preview.volumes).toMatchObject([
      {
        store: queueStore,
        usage: { kind: "helpers", holders: ["lando-helper-stale", ...live] },
        approval: expect.any(String),
      },
    ]);

    const result = await Effect.runPromise(f.prune({ approved: await Effect.runPromise(f.approve) }));

    expect(result.removed.map(({ store }) => store)).toEqual([...removed]);
    expect(result.skipped).toEqual([...skipped]);
    expect(result.unmatchedApprovals).toBeUndefined();
    expect((await f.generation(queueStore)) === undefined).toBe(removed.length > 0);
  },
);

test("reports a volume something else removed after the locked inventory as gone", async () => {
  const provider = resetProvider();
  let raced = false;
  const f = pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: {
      // The first full lookup follows the locked inventory: remove the volume outside Lando there.
      locateVolume: (ref, options) =>
        raced || options?.metadataOnly === true || ref.store !== queueStore
          ? provider.locateVolume(ref, options)
          : provider.locateVolume(ref).pipe(
              Effect.tap(({ identity }) => {
                raced = true;
                return identity === undefined ? Effect.void : provider.removeVolume(ref, identity.generation);
              }),
              Effect.andThen(provider.locateVolume(ref, options)),
            ),
    },
  });
  await f.seedUnheld();

  expect(await Effect.runPromise(f.prune())).toEqual({
    app: desired.name,
    containersRemoved: [],
    removed: [],
    skipped: [{ store: queueStore, scope: "service", reason: "gone" }],
  });
});

test("a volume removed after the locked inventory retires its receipt and reports gone", async () => {
  const provider = resetProvider();
  let raced = false;
  const f = pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: {
      locateVolume: (ref, options) =>
        raced || options?.metadataOnly === true || ref.store !== queueStore
          ? provider.locateVolume(ref, options)
          : provider.locateVolume(ref).pipe(
              Effect.tap(({ identity }) => {
                raced = true;
                return identity === undefined ? Effect.void : provider.removeVolume(ref, identity.generation);
              }),
              Effect.andThen(provider.locateVolume(ref, options)),
            ),
    },
  });
  await f.seedUnheld();
  const located = await Effect.runPromise(provider.locateVolume(volume(queueStore)));
  const identity = located.identity;
  if (identity === undefined) throw new Error("Expected the seeded queue volume identity.");
  const readReceipt = () =>
    Effect.gen(function* () {
      const store = yield* StateStore;
      return yield* readVolumeInitialization(store, identity.coordinationKey);
    }).pipe(Effect.provide(f.layer));
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* StateStore;
      const initialization = yield* volumeInitialization(store, identity);
      yield* initialization.recordCreation;
    }).pipe(Effect.provide(f.layer)),
  );
  expect(await Effect.runPromise(readReceipt())).not.toBeNull();

  expect(await Effect.runPromise(f.prune())).toEqual({
    app: desired.name,
    containersRemoved: [],
    removed: [],
    skipped: [{ store: queueStore, scope: "service", reason: "gone" }],
  });
  expect(await Effect.runPromise(readReceipt())).toBeNull();
});

test("a delete that answers absent after the locked recheck retires the receipt and is not unconfirmed", async () => {
  const provider = resetProvider();
  const failure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "removeVolume",
    message: "Connection dropped.",
    remediation: "Reconnect.",
  });
  const f = pruneFixture({
    provider,
    wanted: without(dbStore, queueStore, webStore),
    harness: {
      providerOverrides: {
        removeVolume: (ref, generation) =>
          ref.store === queueStore
            ? Effect.succeed({ outcome: "absent" as const })
            : ref.store === webStore
              ? Effect.fail(failure)
              : provider.removeVolume(ref, generation),
      },
    },
  });
  await f.seedUnheld();
  const located = await Effect.runPromise(provider.locateVolume(volume(queueStore)));
  const identity = located.identity;
  if (identity === undefined) throw new Error("Expected the seeded queue volume identity.");
  const readReceipt = () =>
    Effect.gen(function* () {
      const store = yield* StateStore;
      return yield* readVolumeInitialization(store, identity.coordinationKey);
    }).pipe(Effect.provide(f.layer));
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* StateStore;
      const initialization = yield* volumeInitialization(store, identity);
      yield* initialization.recordCreation;
    }).pipe(Effect.provide(f.layer)),
  );

  const exit = await Effect.runPromiseExit(f.prune());
  if (!Exit.isFailure(exit)) throw new TypeError("Expected the later delete to fail.");
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    error: failure,
    failureContext: { storagePruned: [dbStore], storagePruneUnconfirmed: [webStore] },
  });
  expect(await Effect.runPromise(readReceipt())).toBeNull();
});

test("a holder found at the recheck that is this app's container beside a live helper is held by the app", async () => {
  const provider = resetProvider();
  const helper = { id: "helper", name: "lando-helper", helper: true as const };
  const f = pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: {
      providerOverrides: {
        // Unheld when listed; under the lock the app's leftover container and a live helper hold it.
        volumeHolders: (ref, options) =>
          ref.store === queueStore && options?.reclaimStaleHelpers === true
            ? provider.volumeHolders(ref).pipe(Effect.map((service) => [helper, ...service]))
            : Effect.succeed([]),
      },
    },
  });
  await f.seed();
  const before = await f.generation(queueStore);

  const result = await Effect.runPromise(f.prune());

  expect(Schema.encodeUnknownSync(StoragePruneResultSchema)(result)).toEqual({
    app: desired.name,
    containersRemoved: [],
    removed: [],
    skipped: [
      {
        store: queueStore,
        scope: "service",
        reason: "held",
        holders: ["lando-helper", expect.any(String)],
        heldBy: "app",
      },
    ],
  });
  expect(await f.generation(queueStore)).toBe(before);
});

test("keeps an owned volume whose listing carries no creation proof without asking for holders", async () => {
  const provider = resetProvider();
  const f = pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: {
      listVolumes: (filter, options) =>
        provider
          .listVolumes(filter, options)
          .pipe(Effect.map((rows) => rows.map(({ identity: _, ...rest }) => rest))),
      providerOverrides: { volumeHolders: () => Effect.die("holders queried without an exact binding") },
    },
  });
  await f.seedUnheld();
  const prior = await f.generation(queueStore);
  expect(await Effect.runPromise(f.prune())).toMatchObject({
    removed: [],
    skipped: [{ store: queueStore, reason: "unproven" }],
  });
  expect(await f.generation(queueStore)).toBe(prior);
});

test("an incomplete inventory fails instead of reporting nothing to prune", async () => {
  const provider = resetProvider();
  const incomplete = new VolumeOperationError({
    providerId: "lando",
    operation: "listVolumes",
    message: "The container engine reported an incomplete storage volume list.",
    remediation: "Repair the volume driver.",
  });
  const f = pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: {
      listVolumes: (filter, options) =>
        options?.requireComplete === true ? Effect.fail(incomplete) : provider.listVolumes(filter),
    },
  });
  await f.seedUnheld();
  const before = await f.generations();
  expect(await Effect.runPromise(Effect.flip(f.preview))).toBe(incomplete);
  expect(await Effect.runPromise(Effect.flip(f.prune()))).toBe(incomplete);
  expect(await f.generations()).toEqual(before);
});

test("approval does not cover a newly unused store, and a store restored to the Landofile is kept", async () => {
  const f = pruneFixture({ wanted: without(queueStore) });
  await f.seedUnheld();
  const before = await f.generations();
  const approved = await Effect.runPromise(f.approve);
  expect(approved).toEqual([expect.any(String)]);

  const current = without(dbStore);
  const result = await Effect.runPromise(
    pruneAppStorage({ approved }, f.target).pipe(
      Effect.provideService(
        AppPlanner,
        AppPlanner.of({ plan: () => Effect.succeed({ ...current, valueModel: 1 as const }) }),
      ),
      Effect.provide(f.layer),
    ),
  );

  expect(result).toMatchObject({ removed: [], skipped: [{ store: dbStore, reason: "not-approved" }] });
  expect(await f.generations()).toEqual(before);
});

test("a volume replaced after preview and before the app lock is not approved", async () => {
  const f = pruneFixture({ wanted: without(queueStore) });
  await f.seedUnheld();
  const approved = await Effect.runPromise(f.approve);
  const previous = await f.generation(queueStore);
  if (previous === undefined) throw new TypeError("Missing seeded generation.");
  await Effect.runPromise(f.provider.removeVolume(volume(queueStore), previous));
  await f.seedUnheld();
  const replacement = await f.generation(queueStore);
  expect(replacement).not.toBe(previous);
  expect(await Effect.runPromise(f.approve)).not.toEqual(approved);

  expect(await Effect.runPromise(f.prune({ approved }))).toMatchObject({
    unmatchedApprovals: approved,
    removed: [],
    skipped: [{ store: queueStore, reason: "not-approved" }],
  });
  expect(await f.generation(queueStore)).toBe(replacement);
});

/** Removes the queue volume natively once its deletion is announced, optionally recreating it. */
const raceAfterAnnouncement = (recreate: boolean) => {
  const provider = resetProvider();
  return pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: {
      onPublish: (event) =>
        event._tag === "message.info" && event.body === `Deleting unused volume ${queueStore}.`
          ? provider.locateVolume(volume(queueStore)).pipe(
              Effect.flatMap(({ identity }) =>
                identity === undefined
                  ? Effect.die("missing seeded generation")
                  : provider.removeVolume(volume(queueStore), identity.generation),
              ),
              Effect.andThen(
                recreate ? Effect.scoped(provider.apply(desired, { reconcile: false })) : Effect.void,
              ),
              Effect.asVoid,
              Effect.orDie,
            )
          : Effect.void,
    },
  });
};

test("a volume recreated after the deletion announcement fails the command without deleting it", async () => {
  const f = raceAfterAnnouncement(true);
  await f.seedUnheld();
  const old = await f.generation(queueStore);

  const error = await Effect.runPromise(Effect.flip(f.prune()));

  expect(error).toMatchObject({ _tag: "VolumeOperationError", store: queueStore });
  expect(`${error.message} ${error.remediation}`).not.toMatch(/\breset\b|no service was started/u);
  const current = await f.generation(queueStore);
  expect(current).toEqual(expect.any(String));
  expect(current).not.toBe(old);
});

test("a volume that vanishes between the recheck and the delete is reported gone, not removed", async () => {
  const f = raceAfterAnnouncement(false);
  await f.seedUnheld();

  expect(await Effect.runPromise(f.prune())).toEqual({
    app: desired.name,
    containersRemoved: [],
    removed: [],
    skipped: [{ store: queueStore, scope: "service", reason: "gone" }],
  });
  expect(await f.generation(queueStore)).toBeUndefined();
});

test("only volumes that pass the recheck are announced; a held one is kept without an announcement", async () => {
  const provider = resetProvider();
  const announced: string[] = [];
  const f = pruneFixture({
    provider,
    wanted: without(dbStore, queueStore),
    harness: {
      onPublish: (event) =>
        Effect.sync(() => {
          if (event._tag === "message.info" && event.body.startsWith("Deleting unused volume"))
            announced.push(event.body);
        }),
      providerOverrides: {
        // The db volume is held when listed; the queue volume gains a holder after it was listed.
        volumeHolders: (ref, options) =>
          ref.store === dbStore || (ref.store === queueStore && options?.reclaimStaleHelpers === true)
            ? Effect.succeed([{ id: `${ref.store}-holder`, name: `${ref.store}-holder` }])
            : provider.volumeHolders(ref, options),
      },
    },
  });
  await f.seedUnheld();
  const before = await f.generations();

  const result = await Effect.runPromise(f.prune());

  expect(result.removed).toEqual([]);
  expect(result.skipped).toEqual(
    expect.arrayContaining([
      { store: dbStore, scope: "service", reason: "held", holders: [`${dbStore}-holder`], heldBy: "other" },
      {
        store: queueStore,
        scope: "service",
        reason: "held",
        holders: [`${queueStore}-holder`],
        heldBy: "other",
      },
    ]),
  );
  expect(announced).toEqual([]);
  expect(await f.generations()).toEqual(before);
});

const inUseRefusal = (inUseBy?: readonly string[]) =>
  new VolumeOperationError({
    providerId: "lando",
    operation: "removeVolume",
    message: "Still in use",
    remediation: "Remove the holder.",
    ...(inUseBy === undefined ? {} : { inUseBy }),
  });

test("an engine's definitive in-use refusal is a held skip even without holder names", async () => {
  const f = pruneFixture({
    wanted: without(queueStore),
    harness: { providerOverrides: { removeVolume: () => Effect.fail(inUseRefusal([])) } },
  });
  await f.seedUnheld();
  const before = await f.generation(queueStore);
  expect(await Effect.runPromise(f.prune())).toMatchObject({
    removed: [],
    skipped: [{ store: queueStore, reason: "held", holders: [] }],
  });
  expect(await f.generation(queueStore)).toBe(before);
});

test("an ambiguous in-use failure fails the prune and reports the delete as unconfirmed", async () => {
  const refusal = inUseRefusal();
  const f = pruneFixture({
    wanted: without(queueStore),
    harness: { providerOverrides: { removeVolume: () => Effect.fail(refusal) } },
  });
  await f.seedUnheld();
  const exit = await Effect.runPromiseExit(f.prune());
  if (!Exit.isFailure(exit)) throw new TypeError("Expected the ambiguous failure.");
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    error: refusal,
    failureContext: { storagePruned: [], storagePruneUnconfirmed: [queueStore] },
  });
});

test("a compound in-use refusal stops the prune with both reasons and the pending volume", async () => {
  const provider = resetProvider();
  const refusal = inUseRefusal([]);
  const crash = new Error("cleanup failed");
  const f = pruneFixture({
    provider,
    harness: {
      providerOverrides: {
        removeVolume: (ref, generation) =>
          ref.store === dbStore
            ? Effect.failCause(Cause.combine(Cause.fail(refusal), Cause.die(crash)))
            : provider.removeVolume(ref, generation),
      },
    },
  });
  await f.seedUnheld();
  const before = await f.generations();
  const exit = await Effect.runPromiseExit(f.prune());
  if (!Exit.isFailure(exit)) throw new TypeError("Combined failure was swallowed");
  expect(exit.cause.reasons).toHaveLength(2);
  expect(exit.cause.reasons.some((reason) => reason._tag === "Die" && reason.defect === crash)).toBe(true);
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    error: { _tag: "VolumeOperationError", operation: "removeVolume", inUseBy: [] },
    failureContext: { storagePruned: [], storagePruneUnconfirmed: [dbStore] },
  });
  expect(await f.generations()).toEqual(before);
});

test("a provider failure keeps its error, reports deletion progress, and a rerun converges", async () => {
  const provider = resetProvider();
  const failure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "removeVolume",
    message: "Connection dropped.",
    remediation: "Reconnect.",
  });
  let failing = true;
  const f = pruneFixture({
    provider,
    wanted: without(dbStore, queueStore, webStore),
    harness: {
      providerOverrides: {
        removeVolume: (ref, generation) =>
          failing && ref.store === queueStore ? Effect.fail(failure) : provider.removeVolume(ref, generation),
      },
    },
  });
  await f.seedUnheld();
  const exit = await Effect.runPromiseExit(f.prune());
  if (!Exit.isFailure(exit)) throw new TypeError("Expected the provider failure.");
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    error: failure,
    failureContext: { storagePruned: [dbStore], storagePruneUnconfirmed: [queueStore] },
  });

  failing = false;
  const rerun = await Effect.runPromise(f.prune());
  expect(rerun.removed.map(({ store }) => store)).toEqual([queueStore, webStore]);
  expect(await f.generations()).toEqual([undefined, undefined, undefined]);
});

test.each(["crash", "interruption"] as const)(
  "a prune %s after a deletion advises rerunning prune, never the reset recovery",
  async (stop) => {
    const provider = resetProvider();
    const f = pruneFixture({
      provider,
      wanted: without(dbStore, queueStore),
      harness: {
        providerOverrides: {
          removeVolume: (ref, generation) =>
            ref.store === queueStore
              ? stop === "crash"
                ? Effect.die(new Error("engine client crashed"))
                : Effect.interrupt
              : provider.removeVolume(ref, generation),
        },
      },
    });
    await f.seedUnheld();
    const exit = await Effect.runPromiseExit(f.prune());
    if (!Exit.isFailure(exit)) throw new TypeError("Expected the prune to stop.");
    const outcome = failureOutcomeFromCause(exit.cause, normalizeDefect);

    expect(outcome.failureContext).toEqual({
      storagePruned: [dbStore],
      storagePruneUnconfirmed: [queueStore],
    });
    expect(storageWorkRecovery(outcome.failureContext)?.remediation).toBe(storagePruneRetryRemediation);
    if (stop === "crash") {
      expect(outcome.error).toBeInstanceOf(LandoInternalError);
      expect(taggedErrorJson(outcome.error).remediation).toContain(storagePruneRetryRemediation);
      expect(taggedErrorJson(outcome.error).remediation).not.toContain("Do not repeat the storage reset");
    }
    expect(await f.generation(queueStore)).toEqual(expect.any(String));
  },
);

test("waits for the app mutation lock held by another operation", async () => {
  const f = pruneFixture({ wanted: without(queueStore) });
  await f.seedUnheld();
  const generation = await f.generation(queueStore);
  const removed = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holding = yield* Effect.forkChild(
        withAppMutationLock(
          f.target.app,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.provide(f.layer)),
      );
      yield* Deferred.await(entered);
      const pruning = yield* Effect.forkChild(Effect.promise(() => Effect.runPromise(f.prune())));
      expect(yield* Effect.promise(() => f.generation(queueStore))).toBe(generation);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holding);
      return (yield* Fiber.join(pruning)).removed;
    }),
  );
  expect(removed).toEqual([{ store: queueStore, scope: "service" }]);
});

test("refuses while an accelerated start is unfinished", async () => {
  const harness = await Effect.runPromise(
    recoveryHarness({
      harnessOptions: {
        providerOverrides: { removeVolume: () => Effect.die("prune deleted during an unfinished start") },
      },
    }),
  );
  const error = await Effect.runPromise(
    Effect.flip(pruneAppStorage(undefined, acceleratedTarget).pipe(Effect.provide(harness.layer))),
  );
  expect(error).toMatchObject({
    _tag: "FileSyncStopError",
    remediation: expect.stringContaining("storage:prune"),
  });
});

test.each(["interactive preview", "execution"] as const)(
  "%s prepares the applied owner, never the changed default",
  async (mode) => {
    let idle = true;
    const provider = resetProvider();
    const owner: RuntimeProviderShape = {
      ...provider,
      id: "lando",
      getStatus: Effect.sync(() => ({ state: idle ? "idle" : "running" })),
      ensureReady: Effect.sync(() => {
        idle = false;
      }),
    };
    const f = pruneFixture({
      provider,
      wanted: { ...without(queueStore), provider: ProviderId.make("docker") },
      harness: {
        selectProvider: (target) =>
          target === "lando" ? Effect.succeed(owner) : Effect.die("selected the changed default provider"),
      },
    });
    await f.seedUnheld();

    // A caller that can't be asked gets told how to proceed without a prompt.
    expect(await Effect.runPromise(Effect.flip(f.preview))).toMatchObject({
      _tag: "ProviderUnavailableError",
      remediation: expect.stringContaining("--yes"),
    });
    expect(idle).toBe(true);

    if (mode === "interactive preview") {
      const preview = await Effect.runPromise(
        previewStoragePrune(f.target, { prepare: true }).pipe(Effect.provide(f.layer)),
      );
      expect(preview.volumes).toMatchObject([{ store: queueStore, approval: expect.any(String) }]);
      expect(await f.generation(queueStore)).toEqual(expect.any(String));
    } else {
      expect((await Effect.runPromise(f.prune())).removed).toEqual([{ store: queueStore, scope: "service" }]);
    }
    expect(idle).toBe(false);
  },
);

test("an owner that stays idle after preparation fails with command-neutral remediation", async () => {
  const provider = resetProvider();
  const owner: RuntimeProviderShape = {
    ...provider,
    id: "lando",
    getStatus: Effect.succeed({ state: "idle" }),
    ensureReady: Effect.void,
  };
  const f = pruneFixture({
    provider,
    wanted: without(queueStore),
    harness: { selectProvider: () => Effect.succeed(owner) },
  });
  await f.seedUnheld();
  const before = await f.generation(queueStore);
  const failure = await Effect.runPromise(Effect.flip(f.prune()));
  expect(failure).toMatchObject({
    _tag: "ProviderUnavailableError",
    remediation: expect.stringContaining("run the same command again"),
  });
  expect(await f.generation(queueStore)).toBe(before);
});

test.each(["interactive preview", "execution"] as const)(
  "%s reloads the Landofile under the lock without recovering managed files",
  async (mode) => {
    const f = pruneFixture({ wanted: without(queueStore) });
    await f.seedUnheld();
    const landofile = join(desired.root, ".lando.yml");
    await writeFile(landofile, "name: read-only-prune\nservices: {}\n");
    const dataRoot = await mkdtemp(join(tmpdir(), "lando-prune-batch-"));
    const readOnlyLandofile = Layer.provide(layerDefault, Layer.effect(StateStore, StateStore));
    const run =
      mode === "interactive preview"
        ? Effect.asVoid(previewStoragePrune(f.target, { prepare: true }))
        : Effect.asVoid(pruneAppStorage(undefined, f.target));
    try {
      const batch = await interruptManagedFileBatch({ appRoot: desired.root, dataRoot });
      const generation = await f.generation(queueStore);
      const result = await Effect.runPromise(
        run.pipe(
          Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: dataRoot })),
          Effect.provide(readOnlyLandofile),
          Effect.provide(f.layer),
          Effect.result,
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ManagedFileTransactionError", reason: "pending-transaction" },
      });
      expect(await Bun.file(batch.path).text()).toBe(beforeBatch);
      expect(await batch.pending()).toMatchObject({ state: "committing" });
      expect(await f.generation(queueStore)).toBe(generation);
    } finally {
      await rm(landofile, { force: true });
      await rm(dataRoot, { force: true, recursive: true });
    }
  },
);
