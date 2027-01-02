import { expect, onTestFinished, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError, ProviderUnavailableError, ProxyError } from "@lando/sdk/errors";
import {
  AbsoluteContainerPath,
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppRouteOwner,
  type AppliedAppPlan,
  type BringDownOptions,
  type BringDownOutcome,
  FileSyncSessionRef,
  type OwnedResourcesCleanupResult,
  PortablePath,
  ServiceName,
  type VolumeInfo,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  DataMover,
  InteractionService,
  LandofileService,
  type OwnedResourcesCleanupOptions,
  PathsService,
  type ProviderError,
  RouterService,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  TestRouterService,
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import * as DiskStateStore from "@lando/state-store/service";
import { DateTime, Effect, Exit, Layer } from "effect";
import {
  beginOrResumeAcceleratedStart,
  openJournal,
} from "../../src/operations/accelerated-start-journal.ts";
import {
  destroyApp,
  destroyAppAtRoot,
  destroyAppForTarget,
  destroyWorkspaceAppAtRoot,
} from "../../src/operations/destroy.ts";
import { scanMissingAppRoots } from "../../src/operations/missing-app-roots.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { emptySnapshots, ownedNativeSnapshot } from "./data-mover-support.ts";
import { byTag, makeHarness, plan as template, web } from "./start-progress-topology-support.ts";

const cacheName = "lando-cache-npm";
const syncTarget = "shop-web-app-mount";

const planAt = (root: AbsolutePath): AppPlan =>
  withAcceleratedBind(
    makeAppPlanFixture({
      ...template,
      id: AppId.make("shop"),
      name: "shop",
      slug: "shop",
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
      primaryService: web.name,
    }),
    web.name,
    {
      type: "bind",
      source: root,
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "app-mount",
      excludes: [],
    },
  );

const volumeAt = (
  root: AbsolutePath,
  nativeName: string,
  labels: Readonly<Record<string, string>> = {},
): VolumeInfo => ({
  ref: { app: AppId.make("shop"), store: nativeName },
  labels: { "dev.lando.provider": "lando", ...labels },
  identity: {
    coordinationKey: nativeName,
    nativeName,
    generation: `generation-${nativeName}`,
    ownerRoot: root,
    origin: "created",
  },
});

type Held = {
  plan: boolean;
  containers: Set<string>;
  volumes: Set<string>;
  /** The app's claims on caches other apps share. */
  cacheClaims: Set<string>;
};

const everything = (): Held => ({
  plan: true,
  containers: new Set(["web"]),
  volumes: new Set(["shop-database"]),
  cacheClaims: new Set([cacheName]),
});
const nothing = (): Held => ({
  plan: false,
  containers: new Set(),
  volumes: new Set(),
  cacheClaims: new Set(),
});

/** What goes wrong during the next run. */
interface Faults {
  cleanup?: ProviderError;
  /** Fails only this observation of the runtime's containers, counted from the first of the scene. */
  listCall?: number;
  routes?: ProxyError;
  /** Kills the run after the containers are gone and before anything else is. */
  interrupt?: boolean;
  brokenLandofile?: boolean;
}

const fault = new ProviderUnavailableError({
  providerId: "lando",
  operation: "test",
  message: "The runtime went away.",
  remediation: "Start it again.",
});

/** One app folder and a runtime that holds what `held` says, resolved by the engine's own evidence rules. */
const scene = async (
  held: Held,
  options: {
    readonly unfinishedStart?: boolean;
    /** The runtime prepares the sync copies itself, and their labels name no app folder. */
    readonly preparedVolumes?: boolean;
    readonly legacyReceipt?: boolean;
  } = {},
) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-root-")));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const root = AbsolutePath.make(join(base, "code", "shop.fix-cart-3f2a9c1e"));
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, ".lando.yml"),
    'name: shop\nevents:\n  pre-destroy:\n    - cmd: exit 7\n      service: ":host"\n',
  );
  const plan = planAt(root);
  const app = { kind: "user" as const, id: plan.id, root };

  const landofileReads: string[] = [];
  const withdrawn: AppRouteOwner[] = [];
  const removedSnapshots: string[] = [];
  const syncSessions = new Set<string>();
  const asked: string[] = [];
  const faults: { next: Faults } = { next: {} };
  let lists = 0;
  let skipped: OwnedResourcesCleanupResult["skipped"];

  const { snapshot, inspectVolumeSnapshot } = ownedNativeSnapshot(plan, () => removedSnapshots.length === 0);
  const applied = (): readonly AppliedAppPlan[] => (held.plan ? [appliedPlanRecord(plan)] : []);
  const volumes = () =>
    [...held.volumes].map((name): VolumeInfo => {
      if (name !== syncTarget) return volumeAt(root, name);
      const copy = volumeAt(root, name, {
        "dev.lando.sync.service": "web",
        "dev.lando.sync.mount-key": "app-mount",
      });
      return options.preparedVolumes === true ? { ref: copy.ref, labels: copy.labels ?? {} } : copy;
    });
  const services = () =>
    [...held.containers].map(
      (name): ServiceRuntimeInfo => ({
        app: plan.id,
        appRoot: root,
        service: ServiceName.make(name),
        providerId: plan.provider,
        containerId: name,
        status: "running",
        publications: { status: "unknown" },
        labels: {
          "dev.lando.app": "shop",
          "dev.lando.app-root": root,
          "dev.lando.service": name,
          "dev.lando.provider": "lando",
        },
      }),
    );
  const preparedVolumes = {
    capabilities: { ...TestRuntimeProvider.capabilities, fileSyncTargets: "prepared-volume" as const },
    ...(options.legacyReceipt
      ? {
          inspectRecordedFileSyncDisposal: () => Effect.succeed({ supported: false, identity: "legacy" }),
          prepareRecordedFileSyncDisposal: () => Effect.die("Cannot dispose an unbound legacy receipt"),
        }
      : {}),
    inspectAppliedFileSync: () => Effect.succeed({ status: "missing" as const }),
    prepareFileSyncTargets: () =>
      Effect.succeed({
        targets: plan.fileSync.map(({ session }) => ({
          session,
          endpoint: {
            _tag: "container" as const,
            containerId: "sync-helper",
            path: AbsoluteContainerPath.make("/sync"),
            volumeName: syncTarget,
          },
        })),
      }),
    quiesceRetainedFileSync: () => Effect.succeed({ preparedVolumeNames: [syncTarget] }),
    disposeFileSyncTargets: () => Effect.sync(() => void held.volumes.delete(syncTarget)),
  };
  const provider = {
    ...TestRuntimeProvider,
    ...(options.preparedVolumes === true ? preparedVolumes : {}),
    id: "lando",
    isAvailable: Effect.succeed(true),
    getStatus: Effect.succeed({ state: "running" as const }),
    canCleanupOwnedResources: Effect.succeed(true),
    appliedPlans: Effect.sync(applied),
    inspectVolumeSnapshot,
    list: () =>
      Effect.suspend(() =>
        ++lists === faults.next.listCall ? Effect.fail(fault) : Effect.succeed(services()),
      ),
    listVolumes: () => Effect.sync(volumes),
    locateVolume: ({ store }: VolumeInfo["ref"]) =>
      Effect.sync(() => ({
        coordinationKey: store,
        nativeName: store,
        presence: held.volumes.has(store) ? ("present" as const) : ("absent" as const),
      })),
    removeVolume: ({ store }: VolumeInfo["ref"]) =>
      Effect.sync(() => ({
        outcome: held.volumes.delete(store) ? ("removed" as const) : ("absent" as const),
      })),
    bringDownObserved: (observed: ServiceRuntimeInfo) =>
      Effect.sync(() => ({
        service: observed.service,
        action: held.containers.delete(observed.containerId ?? "")
          ? ("removed" as const)
          : ("absent" as const),
      })),
    bringDown: (_target: unknown, down: BringDownOptions) =>
      Effect.gen(function* () {
        held.containers.delete(web.name);
        if (faults.next.interrupt === true) return yield* Effect.interrupt;
        const data = down.containers === "remove" && down.volumes && held.volumes.delete("shop-database");
        held.plan = false;
        return {
          kind: "removed",
          containers: [],
          volumesRemoved: { data: data ? 1 : 0, cache: 0 },
        } satisfies BringDownOutcome;
      }),
    resourceOwnership: () =>
      Effect.sync(() =>
        held.volumes.size === 0 && held.cacheClaims.size === 0 && skipped === undefined
          ? undefined
          : {
              appRoot: root,
              ownerKey: appIdentityKey("owner", root),
              providerId: plan.provider,
              appIds: [plan.id],
            },
      ),
    cleanupOwnedResources: (_root: AbsolutePath, cleanup: OwnedResourcesCleanupOptions) =>
      Effect.gen(function* () {
        if (faults.next.cleanup !== undefined) return yield* Effect.fail(faults.next.cleanup);
        const data = cleanup.volumes && held.volumes.delete("shop-database") ? 1 : 0;
        if (cleanup.releaseCaches === true) held.cacheClaims.clear();
        return {
          servicesRemoved: [],
          networksRemoved: 0,
          volumesRemoved: { data, cache: 0 },
          ...(skipped === undefined ? {} : { skipped }),
        };
      }),
  };
  const engine = {
    ...TestFileSyncEngine,
    id: "mutagen",
    isAvailable: Effect.succeed(true),
    listSessions: () =>
      Effect.sync(() =>
        [...syncSessions].flatMap((ref) =>
          plan.fileSync.map(({ session }) => ({
            ...session,
            ref: FileSyncSessionRef.make(ref),
            spec: session,
            status: "running" as const,
            lastUpdatedAt: DateTime.makeUnsafe("2026-01-01"),
          })),
        ),
      ),
    terminateSession: (ref: FileSyncSessionRef) => Effect.sync(() => void syncSessions.delete(ref)),
  };
  const harness = makeHarness({
    plannedApp: plan,
    fileSync: engine,
  });
  const paths = makeLandoPaths({ userDataRoot: join(base, "state"), userCacheRoot: join(base, "cache") });
  const layer = Layer.mergeAll(
    harness.layer,
    // The journal inventory lists files, which a store in memory does not have.
    DiskStateStore.layerAt(paths.roots),
    Layer.succeed(PathsService, paths),
    Layer.succeed(DataMover, {
      ...emptySnapshots,
      listSnapshots: () => Effect.sync(() => (removedSnapshots.length === 0 ? [snapshot] : [])),
      removeSnapshot: ({ id }) => Effect.sync(() => void removedSnapshots.push(id)),
    }),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.suspend(() => {
          landofileReads.push("load");
          return faults.next.brokenLandofile === true
            ? Effect.fail(
                new LandofileValidationError({
                  message: "The Landofile is invalid.",
                  remediation: "Fix it.",
                  file: ".lando.yml",
                  issues: [],
                }),
              )
            : Effect.succeed(literalTestLandofile({ name: "shop", services: {} }));
        }),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: () =>
          Effect.sync(() => {
            landofileReads.push("plan");
            return {
              ...withProjectEvents(plan, { "pre-destroy": [{ cmd: "exit 7", service: ":host" }] }),
              valueModel: 1 as const,
            };
          }),
      }),
    ),
    Layer.mock(InteractionService, {
      id: "test",
      isInteractive: Effect.sync(() => {
        asked.push("interactive?");
        return true;
      }),
    }),
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...TestRouterService,
        removeRoutes: (owner) =>
          Effect.suspend(() => {
            if (faults.next.routes !== undefined) return Effect.fail(faults.next.routes);
            withdrawn.push(owner);
            return Effect.void;
          }),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([plan.provider]),
        select: () => Effect.succeed(provider),
        appliedPlansFor: (at) => Effect.sync(() => applied().filter((entry) => entry.root === at)),
        appliedState: (at, target) => resolveTeardownEvidence(at, [provider], target),
        resourceOwnership: (id) =>
          id === plan.provider ? provider.resourceOwnership() : Effect.succeed(undefined),
      }),
    ),
  );
  if (options.unfinishedStart === true) {
    held.volumes.add(syncTarget);
    syncSessions.add("old");
    await Effect.runPromise(
      beginOrResumeAcceleratedStart(plan, app).pipe(
        Effect.flatMap((start) =>
          start.advance("record-sessions").pipe(Effect.andThen(start.advance("record-apply-intent"))),
        ),
        Effect.provide(layer),
      ),
    );
  }
  return {
    base,
    root,
    plan,
    app,
    held,
    layer,
    events: harness.events,
    landofileReads,
    asked,
    withdrawn,
    removedSnapshots,
    syncSessions,
    faults,
    leaveBehind: (entries: OwnedResourcesCleanupResult["skipped"]) => {
      skipped = entries;
    },
    journal: () =>
      Effect.runPromise(
        openJournal(app).pipe(
          Effect.flatMap((bucket) => bucket.get),
          Effect.provide(layer),
        ),
      ),
    destroy: () => Effect.runPromiseExit(destroyWorkspaceAppAtRoot(root).pipe(Effect.provide(layer))),
  };
};
type Scene = Awaited<ReturnType<typeof scene>>;

const expectNothingLeft = async (s: Scene) => {
  expect(s.held).toEqual(nothing());
  expect([...s.syncSessions]).toEqual([]);
  expect(await s.journal()).toBeNull();
  expect(s.withdrawn.map(({ ownerKey }) => ownerKey)).toContain(appIdentityKey("owner", s.root));
  expect(s.removedSnapshots).toEqual([]);
};

/** No Landofile read, no step and no question about one, and none of the notices a skipped step publishes. */
const expectNoLandofile = (s: Scene, exit: Awaited<ReturnType<Scene["destroy"]>>) => {
  expect(s.landofileReads).toEqual([]);
  expect(s.asked).toEqual([]);
  expect(Exit.isSuccess(exit) && exit.value.landofileEvents).toBeUndefined();
  expect([...byTag(s.events, "message.warn"), ...byTag(s.events, "message.info")]).toEqual([]);
};

test("the scene's pre-destroy step fails an ordinary destroy", async () => {
  const s = await scene(everything());
  const exit = await Effect.runPromiseExit(
    destroyAppForTarget({ volumes: true, yes: true }, { plan: s.plan, root: s.root, app: s.app }).pipe(
      Effect.provide(s.layer),
    ),
  );
  expect(exit).toMatchObject({ _tag: "Failure" });
  expect(String(exit)).toContain("LandofileEventStepFailedError");
  expect(s.landofileReads).toEqual(["load", "plan"]);
  expect(s.held.containers.size).toBe(1);
});

test.each([
  ["present", false],
  ["gone", false],
  ["gone", true],
] as const)("never reads the Landofile (folder=%s, unfinished start=%p)", async (folder, unfinishedStart) => {
  const s = await scene(everything(), { unfinishedStart });
  if (folder === "gone") await rm(s.root, { recursive: true });

  const exit = await s.destroy();

  expect(exit).toMatchObject({
    _tag: "Success",
    value: { outcome: "destroyed", dataVolumesRemoved: true, snapshotsRemoved: 0 },
  });
  expectNoLandofile(s, exit);
  await expectNothingLeft(s);
  expect(await Bun.file(join(s.root, ".lando.yml")).exists()).toBe(folder === "present");
});

test.each([false, true])(
  "an unfinished start refuses while the folder exists, until a destroy that keeps the data settles it (prepared volumes=%p)",
  async (preparedVolumes) => {
    const s = await scene(everything(), { unfinishedStart: true, preparedVolumes });
    const before = structuredClone(s.held);

    const failure = await Effect.runPromise(
      destroyWorkspaceAppAtRoot(s.root).pipe(Effect.provide(s.layer), Effect.flip),
    );

    expect(failure).toMatchObject({
      _tag: "FileSyncStopError",
      remediation: `Run \`lando destroy --keep-data\` in ${s.root}, then run the same command again.`,
    });
    expect(s.held).toEqual(before);
    expect([...s.syncSessions]).toEqual(["old"]);
    expect(await s.journal()).toMatchObject({ phase: "apply-intent" });
    expect(s.withdrawn).toEqual([]);
    expect(s.landofileReads).toEqual([]);
    if (!preparedVolumes) return;

    const kept = await Effect.runPromiseExit(
      destroyApp({ volumes: false, yes: true }, { plan: s.plan, root: s.root, app: s.app }).pipe(
        Effect.provide(s.layer),
      ),
    );
    expect(kept).toMatchObject({ _tag: "Success", value: { dataVolumesRemoved: false } });
    expect([...s.held.volumes]).toEqual(["shop-database"]);
    expect(await s.journal()).toBeNull();

    expect(await s.destroy()).toMatchObject({ _tag: "Success", value: { dataVolumesRemoved: true } });
    await expectNothingLeft(s);
  },
);

test("keeps only the sync copies Lando cannot delete once the folder is gone, and apps:gc lists them", async () => {
  for (const held of [
    everything(),
    { ...everything(), plan: false, containers: new Set(["web", "worker"]) },
  ]) {
    const s = await scene(held, { unfinishedStart: true, preparedVolumes: true, legacyReceipt: !held.plan });
    await rm(s.root, { recursive: true });

    for (const run of [1, 2]) {
      expect(await s.destroy()).toMatchObject({ _tag: "Success" });
      expect(s.held).toEqual({ ...nothing(), volumes: new Set([syncTarget]) });
      expect([...s.syncSessions]).toEqual([]);
      expect(await s.journal()).toMatchObject({ phase: "apply-intent" });
      expect(s.withdrawn.map(({ ownerKey }) => ownerKey)).toContain(appIdentityKey("owner", s.root));
      const warnings = byTag(s.events, "message.warn");
      expect(warnings).toHaveLength(run);
      expect(warnings.at(-1)).toMatchObject({
        code: "LANDO_FILE_SYNC_COPIES_KEPT",
        body: expect.stringContaining(s.root),
        context: { path: s.root, volumes: syncTarget },
      });
    }
    const { candidates } = await Effect.runPromise(scanMissingAppRoots().pipe(Effect.provide(s.layer)));
    expect(candidates).toMatchObject([
      { root: s.root, journals: [{ phase: "apply-intent" }], fileSyncCopiesRemovable: false },
    ]);
  }
});

test("a Landofile that does not load stops nothing", async () => {
  const s = await scene(everything());
  s.faults.next = { brokenLandofile: true };
  const exit = await s.destroy();
  expectNoLandofile(s, exit);
  await expectNothingLeft(s);
});

test.each([
  ["volumes no applied plan names", { ...everything(), plan: false, containers: new Set<string>() }],
  ["containers without an applied plan", { ...nothing(), containers: new Set(["web", "worker"]) }],
  ["a container the applied plan does not name", { ...everything(), containers: new Set(["web", "worker"]) }],
  ["only a claim on a shared cache", { ...nothing(), cacheClaims: new Set([cacheName]) }],
])("removes %s", async (_name, held) => {
  const s = await scene(held);
  expect(await s.destroy()).toMatchObject({ _tag: "Success" });
  await expectNothingLeft(s);
});

test("withdraws the routes of an app that has no resource left", async () => {
  const s = await scene(nothing());
  expect(await s.destroy()).toMatchObject({ _tag: "Success", value: { outcome: "unchanged" } });
  await expectNothingLeft(s);
});

test("withdraws the routes when only an unfinished start is left", async () => {
  const s = await scene(nothing(), { unfinishedStart: true });
  await rm(s.root, { recursive: true });
  s.held.volumes.clear();
  expect(await s.destroy()).toMatchObject({ _tag: "Success" });
  await expectNothingLeft(s);
});

test.each([true, false])("reports what the runtime could not remove (applied plan=%s)", async (plan) => {
  const s = await scene({ ...everything(), plan });
  const skipped = [
    { appId: s.plan.id, kind: "volume" as const, resource: "shop-uploads", reason: "it changed" },
  ];
  s.leaveBehind(skipped);
  expect(await s.destroy()).toMatchObject({ _tag: "Success", value: { skipped } });
});

test.each([
  ["the runtime fails to clean up", { cleanup: fault }],
  [
    "the router fails",
    { routes: new ProxyError({ message: "No.", proxyId: "test", remediation: "Retry." }) },
  ],
  ["the run is killed", { interrupt: true }],
] as const)("fails when %s, and a second run finishes", async (_name, faults) => {
  for (const unfinishedStart of [false, true]) {
    const s = await scene(everything(), { unfinishedStart });
    if (unfinishedStart) await rm(s.root, { recursive: true });
    s.faults.next = { ...faults };
    expect(Exit.isFailure(await s.destroy())).toBe(true);
    s.faults.next = {};
    expect(await s.destroy()).toMatchObject({ _tag: "Success" });
    await expectNothingLeft(s);
  }
});

test.each([1, 2, 3])(
  "a container list that fails on call %p never leaves a container unreported",
  async (call) => {
    const s = await scene({ ...everything(), containers: new Set(["web", "worker"]) });
    s.faults.next = { listCall: call };
    const exit = await s.destroy();
    if (Exit.isSuccess(exit)) expect([...s.held.containers]).toEqual([]);
    s.faults.next = {};
    expect(await s.destroy()).toMatchObject({ _tag: "Success" });
    await expectNothingLeft(s);
  },
);

test.each([
  ["the folder", (s: Scene) => s.root],
  ["its parent", (s: Scene) => join(s.root, "..")],
] as const)("refuses when a symlink replaced %s", async (_name, swapped) => {
  for (const held of [everything(), nothing()]) {
    const s = await scene(held);
    const path = swapped(s);
    await rename(path, join(s.base, "moved"));
    await symlink(join(s.base, "moved"), path, "dir");
    const before = structuredClone(s.held);

    const failure = await Effect.runPromise(
      destroyWorkspaceAppAtRoot(s.root).pipe(Effect.provide(s.layer), Effect.flip),
    );

    expect(failure).toMatchObject({ _tag: "AppResolveError", reason: "mismatch" });
    expect(s.held).toEqual(before);
    expect(s.withdrawn).toEqual([]);

    await rm(path);
    expect(await s.destroy()).toMatchObject({ _tag: "Success" });
    await expectNothingLeft(s);
  }
});

test("destroy --root --purge removes the snapshots it kept, once the folder is gone", async () => {
  const s = await scene(everything());
  await s.destroy();
  await rm(s.root, { recursive: true });
  const purge = destroyAppAtRoot(s.root, { purgeSnapshots: true, yes: true }).pipe(Effect.provide(s.layer));

  expect(await Effect.runPromise(purge)).toMatchObject({ outcome: "destroyed", snapshotsRemoved: 1 });
  expect(s.removedSnapshots).toEqual(["owned"]);
  expect(await Effect.runPromise(purge)).toMatchObject({ outcome: "unchanged", snapshotsRemoved: 0 });
});
