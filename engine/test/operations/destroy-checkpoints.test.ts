import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCheckpoints, publishCheckpoint } from "@lando/data-mover/checkpoints";
import { makeDataMoverService } from "@lando/data-mover/service";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  SNAPSHOT_INFO_VERSION,
  ServiceName,
  SnapshotInfo,
  type VolumeInfo,
  type VolumeSnapshotArtifact,
  planAppIdentity,
  snapshotHandle,
} from "@lando/sdk/schema";
import { DataMover, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Schema } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { planDestroy, previewDestroy } from "../../src/operations/destroy-preview.ts";
import { makeSnapshotPurgeSelection, removeSnapshots } from "../../src/operations/destroy-snapshots.ts";
import { provisionBucketSpecForKey } from "../../src/operations/worktree-provision.ts";
import { byTag, makeHarness, plan } from "./destroy-progress-topology-support.ts";

const catalog = async (base: string, providerRegistry?: typeof RuntimeProviderRegistry.Service) => {
  const paths = makeLandoPaths({
    env: {},
    userDataRoot: join(base, "state"),
    userCacheRoot: join(base, "cache"),
    userConfRoot: join(base, "conf"),
    systemPluginRoot: join(base, "sys"),
  });
  const access = await Effect.runPromise(
    PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  const stateStore = makeStateStore({ privateFileAccess: access, roots: paths.roots });
  const mover = makeDataMoverService(
    Effect.succeed(TestRuntimeProvider),
    { publish: () => Effect.void, redactText: (text) => text },
    { paths, stateStore, privateFileAccess: access, ...(providerRegistry && { providerRegistry }) },
  );
  const put = async (info: SnapshotInfo) => {
    const directory = join(paths.ownerSnapshotsDir(info.owner.ownerKey), info.store.store);
    const sidecar = join(directory, `${info.id}.json`);
    await mkdir(directory, { recursive: true });
    await writeFile(
      sidecar,
      JSON.stringify({ version: SNAPSHOT_INFO_VERSION, data: Schema.encodeSync(SnapshotInfo)(info) }),
    );
    return { sidecar, archive: join(directory, `${info.id}.tar`) };
  };
  return { paths, stateStore, mover, put };
};

test.each([true, false])(
  "an orphaned root retains checkpoints until purge (snapshot still present: %s)",
  async (available) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-checkpoint-")));
    const harness = makeHarness();
    try {
      const root = AbsolutePath.make(join(base, "missing-app"));
      const { paths, stateStore, mover, put } = await catalog(base);
      const owner = planAppIdentity({ root });
      const app = AppId.make("orphan");
      const info: SnapshotInfo = {
        owner,
        id: randomUUID(),
        store: { app, store: "database" },
        digest: new Bun.CryptoHasher("sha256").update("payload").digest("hex"),
        sizeBytes: 7,
        createdAt: DateTime.makeUnsafe(0),
      };
      const { archive, sidecar } = await put(info);
      await writeFile(archive, "payload");
      const handle = snapshotHandle(info);
      const checkpoint = {
        id: randomUUID(),
        owner,
        dataName: app,
        recoveryReason: "manual",
        createdAt: DateTime.makeUnsafe(0),
        members: [{ service: ServiceName.make("database"), store: info.store.store, handle }],
      } as const;
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* publishCheckpoint(checkpoint);
          yield* destroyAppAtRoot(root, { volumes: true, yes: true });
          expect((yield* listCheckpoints(owner)).map(({ id }) => id)).toEqual([checkpoint.id]);
          expect(yield* Effect.promise(() => Bun.file(archive).exists())).toBe(true);
          if (!available) yield* Effect.promise(() => Promise.all([unlink(sidecar), unlink(archive)]));

          const preview = yield* previewDestroy(
            planDestroy({ kind: "missing", path: root }, { volumes: true, purgeSnapshots: true }),
          );
          expect(preview.inventory).toMatchObject({ snapshots: available ? 1 : 0, checkpoints: 1 });
          expect(preview.actions).toMatchObject({ checkpoints: "remove", retainedFileSyncCopies: "remove" });
          expect((yield* listCheckpoints(owner)).map(({ id }) => id)).toEqual([checkpoint.id]);

          const purged = yield* destroyAppAtRoot(root, { purgeSnapshots: true, yes: true });

          expect(purged).toMatchObject({ outcome: "destroyed", snapshotsRemoved: available ? 1 : 0 });
          expect(yield* listCheckpoints(owner)).toEqual([]);
          expect(yield* mover.listSnapshots({ ownerKey: owner.ownerKey })).toEqual([]);
          expect(yield* Effect.promise(() => Bun.file(archive).exists())).toBe(false);
        }).pipe(
          Effect.provideService(DataMover, mover),
          Effect.provideService(PathsService, paths),
          Effect.provideService(StateStore, stateStore),
          Effect.provide(harness.layer),
        ),
      );
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test("purge with unreadable worktree seed evidence leaves native snapshot metadata unchanged", async () => {
  const engine = { endpoint: "/run/managed", fingerprint: "engine-a" };
  const harness = makeHarness({ inspectVolumeSnapshot: () => Effect.succeed({ status: "present", engine }) });
  const base = await realpath(harness.userDataRoot);
  const root = AbsolutePath.make(join(base, "shop"));
  await Bun.write(join(root, ".lando.yml"), "name: shop\n");
  const owner = planAppIdentity({ root });
  const { paths, stateStore, mover, put } = await catalog(base);
  const snapshot = { id: "database", digest: "sha256:db", sizeBytes: 7 };
  const native = { ...snapshot, provider: "lando", format: "native" } as const;
  const store = { app: AppId.make("shop"), store: "database" };
  const { sidecar } = await put({ owner, store, ...snapshot, native, createdAt: DateTime.makeUnsafe(0) });
  const before = await Bun.file(sidecar).text();
  const provision = provisionBucketSpecForKey(`${owner.ownerKey}.json`);
  const bucket = await Effect.runPromise(stateStore.open(provision));
  await Bun.write(bucket.path, "corrupt");

  const refused = await Effect.runPromise(
    withResolvedCwd(root, destroyApp({ volumes: true, purgeSnapshots: true, yes: true })).pipe(
      Effect.provideService(DataMover, mover),
      Effect.provideService(PathsService, paths),
      Effect.provideService(StateStore, stateStore),
      Effect.provide(harness.layer),
      Effect.flip,
    ),
  );
  expect(refused).toMatchObject({ _tag: "StateStoreError", reason: "decode" });
  expect(await Bun.file(sidecar).text()).toBe(before);
});

test.each(["missing root", "provider-scoped destroy", "missing pinned image"] as const)(
  "purge validates every recording engine for the root before opening the destroy bracket: %s",
  async (scenario) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-native-")));
    const harness = makeHarness();
    try {
      const root = AbsolutePath.make(join(base, "shop"));
      if (scenario === "provider-scoped destroy") await mkdir(root);
      const owner = planAppIdentity({ root });
      const app = AppId.make("shop");
      const original = { endpoint: "/run/managed", fingerprint: "engine-a" };
      const runtime = { engine: original, running: true, preparations: 0 };
      const removed: string[] = [];
      let images: VolumeSnapshotArtifact[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        select: (id) =>
          Effect.succeed({
            ...TestRuntimeProvider,
            id: String(id),
            getStatus: Effect.sync(() => ({
              state: id === "lando" && !runtime.running ? ("idle" as const) : ("running" as const),
            })),
            ensureReady: Effect.sync(() => {
              if (id === "lando") {
                runtime.running = true;
                runtime.preparations++;
              }
            }),
            listVolumeSnapshots: () => Effect.succeed(images.filter(({ ref }) => ref.provider === id)),
            inspectVolumeSnapshot: (snapshot) =>
              Effect.sync(() => ({
                engine: id === "lando" ? runtime.engine : original,
                status:
                  (id !== "lando" || runtime.running) &&
                  images.some(({ ref }) => ref.id === snapshot.id && ref.provider === id)
                    ? ("present" as const)
                    : ("absent" as const),
              })),
            removeVolumeSnapshot: (ref) => Effect.sync(() => void removed.push(ref.id)),
          }),
      });
      const { paths, stateStore, mover, put } = await catalog(base, registry);
      const member = async (provider: string, store: string) => {
        const native = {
          provider,
          id: store,
          engine: original,
          digest: `sha256:${store}`,
          sizeBytes: 7,
          format: "native",
        } as const;
        const info = {
          owner,
          id: store,
          store: { app, store },
          digest: native.digest,
          sizeBytes: native.sizeBytes,
          native,
          createdAt: DateTime.makeUnsafe(0),
        };
        await put(info);
        images.push({ ref: native, createdAt: info.createdAt, labels: {} });
        return { service: ServiceName.make(store), store, handle: snapshotHandle(info) };
      };
      const checkpoint = {
        id: randomUUID(),
        owner,
        dataName: app,
        recoveryReason: "manual",
        createdAt: DateTime.makeUnsafe(0),
        members: [await member("other", "cache"), await member("lando", "database")],
      } as const;
      const destroy = (purgeSnapshots: boolean) =>
        scenario !== "provider-scoped destroy"
          ? destroyAppAtRoot(root, { purgeSnapshots, yes: true })
          : withResolvedCwd(
              root,
              destroyApp({ purgeSnapshots, providerId: ProviderId.make("other"), yes: true }),
            );
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* publishCheckpoint(checkpoint);
          if (scenario === "missing pinned image")
            images = images.filter(({ ref }) => ref.provider !== "lando");
          runtime.engine = { ...original, fingerprint: "engine-b" };
          runtime.running = false;
          yield* destroy(false);
          expect(yield* listCheckpoints(owner)).toEqual([checkpoint]);
          expect(runtime.running).toBe(false);

          const refused = yield* destroy(true).pipe(Effect.result);

          expect(byTag(harness.events, "pre-destroy")).toEqual([]);
          expect(refused).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
          expect(runtime.preparations).toBe(1);
          expect(removed).toEqual([]);
          expect(yield* listCheckpoints(owner)).toEqual([checkpoint]);
          expect((yield* mover.listSnapshots({})).map((info) => info.checkpointRefs)).toEqual([
            [checkpoint.id],
            [checkpoint.id],
          ]);
          runtime.engine = original;
          runtime.running = false;
          expect(yield* destroy(true)).toMatchObject({ snapshotsRemoved: 2 });
          expect(runtime.preparations).toBe(2);
          expect(removed.sort()).toEqual(["cache", "database"]);
          expect(yield* listCheckpoints(owner)).toEqual([]);
          expect(yield* mover.listSnapshots({})).toEqual([]);
        }).pipe(
          Effect.provideService(DataMover, mover),
          Effect.provideService(PathsService, paths),
          Effect.provideService(StateStore, stateStore),
          Effect.provideService(RuntimeProviderRegistry, registry),
          Effect.provide(harness.layer),
        ),
      );
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test.each(["idle", "unavailable"] as const)(
  "destroy preview distinguishes recorded stores from an %s runtime without preparing it",
  async (state) => {
    const harness = makeHarness();
    const root = AbsolutePath.make(join(await realpath(harness.userDataRoot), "gone"));
    const applied = { ...plan, root, identity: planAppIdentity({ root }) };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([plan.provider]),
      appliedStateInventory: () => Effect.succeed({ plans: [applied], unreadable: [] }),
      observeRuntime: Effect.succeed([
        {
          providerId: plan.provider,
          appliedPlans: [applied],
          runtimeObservation: { state },
          services: [],
          volumes: [],
        },
      ]),
      select: () => Effect.die("Preview must not prepare the provider"),
      resolveTeardownEvidence: () => Effect.die("Preview must not run teardown"),
    });
    try {
      const result = await Effect.runPromise(
        previewDestroy(planDestroy({ kind: "missing", path: root }, { volumes: false })).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry),
          Effect.provide(harness.layer),
        ),
      );
      const [provider] = result.inventory.providers;
      expect(provider?.recorded).toMatchObject([{ dataStores: ["database"] }]);
      expect(provider?.runtime).toEqual({ state: state === "idle" ? "idle" : "unknown" });
      await mkdir(root);
      const withoutLandofile = await Effect.runPromise(
        withResolvedCwd(root, previewDestroy(planDestroy({ kind: "app" }, {}))).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry),
          Effect.provide(harness.layer),
        ),
      );
      expect(withoutLandofile.inventory.providers).toEqual(result.inventory.providers);
      expect(harness.events).toEqual([]);
    } finally {
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test("a colocated scratch ownership record alone cannot name a user app for destroy preview", async () => {
  const harness = makeHarness();
  try {
    const root = AbsolutePath.make(await realpath(harness.userDataRoot));
    const identity = planAppIdentity({ root });
    const scratch = {
      ...plan,
      root,
      identity,
      extensions: { "@lando/core/scratch": { id: plan.id } },
    };
    const preview = (appIds: readonly AppId[]) => {
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([plan.provider]),
        appliedStateInventory: () => Effect.succeed({ plans: [scratch], unreadable: [] }),
        observeRuntime: Effect.succeed([
          {
            providerId: plan.provider,
            appliedPlans: [scratch],
            runtimeObservation: { state: "idle" },
            services: [],
            volumes: [],
          },
        ]),
        resourceOwnership: (providerId) => Effect.succeed({ ...identity, providerId, appIds }),
        select: () => Effect.die("Preview must not prepare the provider"),
        resolveTeardownEvidence: () => Effect.die("Preview must not run teardown"),
      });
      return withResolvedCwd(root, previewDestroy(planDestroy({ kind: "app" }, {}))).pipe(
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provide(harness.layer),
      );
    };
    const mixed = await Effect.runPromise(preview([scratch.id, AppId.make("former-user-app")]));
    expect(mixed.inventory.providers[0]?.recorded).toEqual([]);
    expect((await Effect.runPromise(Effect.flip(preview([scratch.id]))))._tag).toBe("LandofileNotFoundError");
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("preview finds retained volumes without a plan and excludes other owners and providers", async () => {
  const harness = makeHarness();
  try {
    const dataRoot = await realpath(harness.userDataRoot);
    const root = AbsolutePath.make(join(dataRoot, "gone"));
    const volume = (
      nativeName: string,
      ownerRoot = root,
      labels: Readonly<Record<string, string>> = {},
    ): VolumeInfo => ({
      ref: { app: plan.id, store: nativeName },
      labels: { [LANDO_DATA_ROOT_LABEL]: dataRoot, ...labels },
      identity: { coordinationKey: nativeName, nativeName, generation: "1", ownerRoot, origin: "created" },
    });
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([plan.provider, ProviderId.make("other")]),
      appliedStateInventory: (id) =>
        id === plan.provider
          ? Effect.succeed({ plans: [], unreadable: [] })
          : Effect.die("unselected provider"),
      observeRuntime: Effect.succeed([
        {
          providerId: plan.provider,
          appliedPlans: [],
          runtimeObservation: { state: "running" },
          services: [],
          volumes: [
            volume("database"),
            volume("cache", root, { "dev.lando.storage-kind": "cache" }),
            volume("sibling", AbsolutePath.make(join(dataRoot, "sibling"))),
            volume("scratch", root, { "dev.lando.scratch": "TRUE" }),
            volume("global", root, { "dev.lando.scope": "global" }),
            volume("foreign", root, { [LANDO_DATA_ROOT_LABEL]: join(dataRoot, "other") }),
          ],
        },
      ]),
    });
    const preview = await Effect.runPromise(
      previewDestroy(
        planDestroy({ kind: "missing", path: root }, { providerId: plan.provider, volumes: true }),
      ).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(harness.layer)),
    );
    expect(preview.inventory.providers).toEqual([
      {
        providerId: plan.provider,
        recorded: [],
        runtime: { state: "observed", containers: [], dataVolumes: ["database"], appCacheVolumes: ["cache"] },
      },
    ]);
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
});

test.each([true, false])(
  "owner purge refuses a replaced native sidecar after preflight (missing at verification %s)",
  async (missing) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-replaced-")));
    try {
      const root = AbsolutePath.make(join(base, "shop"));
      const owner = planAppIdentity({ root });
      const snapshot = { id: "database", digest: "sha256:db", sizeBytes: 7 };
      const native = { ...snapshot, provider: "third", format: "native" } as const;
      const store = { app: AppId.make("shop"), store: "database" };
      const info = { owner, store, ...snapshot, native, createdAt: DateTime.makeUnsafe(0) };
      const removed: string[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        select: () =>
          Effect.succeed({
            ...TestRuntimeProvider,
            id: native.provider,
            listVolumeSnapshots: () =>
              Effect.succeed([{ ref: native, createdAt: info.createdAt, labels: {} }]),
            removeVolumeSnapshot: (ref) => Effect.sync(() => void removed.push(ref.id)),
          }),
      });
      const { paths, stateStore, mover, put } = await catalog(base, registry);
      const { sidecar } = await put(info);
      let listed = false;
      const disappearing = {
        ...mover,
        listSnapshots: (filter: Parameters<typeof mover.listSnapshots>[0]) =>
          mover.listSnapshots(filter).pipe(
            Effect.tap(() => {
              if (!missing || listed) return Effect.void;
              listed = true;
              return Effect.promise(() => unlink(sidecar));
            }),
          ),
      };
      const refused = await Effect.runPromise(
        Effect.gen(function* () {
          const selection = yield* makeSnapshotPurgeSelection({
            roots: [root],
            preparedOwners: new Set([native.provider]),
          });
          yield* Effect.promise(() => put({ ...info, createdAt: DateTime.makeUnsafe(1) }));
          return yield* removeSnapshots(selection.snapshots).pipe(Effect.flip);
        }).pipe(
          Effect.provideService(DataMover, disappearing),
          Effect.provideService(PathsService, paths),
          Effect.provideService(StateStore, stateStore),
          Effect.provideService(RuntimeProviderRegistry, registry),
        ),
      );
      expect(refused).toMatchObject({ operation: "verify-sidecar" });
      expect(removed).toEqual([]);
      expect(await Bun.file(sidecar).exists()).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
