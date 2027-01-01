import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { loadLandofileFile } from "@lando/landofile/service";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import type { LandoEvent } from "@lando/sdk/events";
import { LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type AppliedAppPlan,
  type BringDownOutcome,
  type ContainerDisposition,
  type EngineIdentity,
  FileSyncSessionRef,
  PortablePath,
  ProviderId,
  type ResourceOwnership,
  ServiceName,
  type ServiceShutdownObservation,
  type VolumeInfo,
  type VolumeRef,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import type {
  AppliedOrphanGroup,
  BringDownOptions,
  ListFilter,
  OwnedResourcesCleanupOptions,
  ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  AppPlanner,
  EventService,
  LandofileService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  ShellRunner,
  StateStore,
  ToolingEngine,
} from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect";
import {
  beginOrResumeAcceleratedStart,
  readJournal,
} from "../../src/operations/accelerated-start-journal.ts";
import { HeldAppLockKeys, withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { stopAppAtRoot } from "../../src/operations/stop.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import {
  ProjectApprovalPrompt,
  ProjectApprovalRootPin,
  pinProjectApprovalRoot,
  projectApprovalLayer,
  verifyNativeProjectRootPin,
} from "../../src/project-approval/authorize.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { TeardownProvider } from "../../src/providers/app-placement.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";
import { web } from "./destroy-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const otherProviderId = ProviderId.make("docker");
const dataRoot = await mkdtemp(join(tmpdir(), "lando-stop-at-root-data-"));
afterAll(() => rm(dataRoot, { recursive: true, force: true }));

const ownerKey = (root: string): string => appIdentityKey("owner", root);

const planAt = (root: string, provider = providerId) =>
  makeAppliedAppPlanFixture({
    id: AppId.make("stop-at-root"),
    name: "stop-at-root",
    slug: "stop-at-root",
    root: AbsolutePath.make(root),
    identity: { appRoot: AbsolutePath.make(root), ownerKey: ownerKey(root) },
    provider,
    services: {},
  });

const acceleratedPlanAt = (root: string): AppPlan =>
  withAcceleratedBind({ ...planAt(root), events: {}, services: { [web.name]: web } }, web.name, {
    type: "bind",
    source: AbsolutePath.make(root),
    target: PortablePath.make("/app"),
    readOnly: false,
    realization: "accelerated",
    mountKey: "app-mount",
    excludes: [],
  });

const orphanGroup = (
  root: string,
  services: ReadonlyArray<string>,
  appId = AppId.make("orphan-app"),
): AppliedOrphanGroup => ({
  providerId,
  appId,
  services: services.map((name) => ({
    app: appId,
    appRoot: AbsolutePath.make(root),
    service: ServiceName.make(name),
    providerId,
    status: "running" as const,
    containerId: `container-${name}`,
    publications: { status: "unknown" as const },
  })),
  volumes: [],
});

const ownershipAt = (root: string): ResourceOwnership => ({
  appRoot: AbsolutePath.make(root),
  ownerKey: ownerKey(root),
  providerId,
  appIds: [AppId.make("owned-app")],
});

const invalidLandofile = new LandofileValidationError({
  message: "The current Landofile is invalid.",
  remediation: "Fix the current Landofile before applying it.",
  file: ".lando.yml",
  issues: [{ path: [], message: "invalid test fixture" }],
});

const makeHarness = (input: {
  readonly appliedPlan?: AppliedAppPlan;
  readonly orphans?: ReadonlyArray<AppliedOrphanGroup>;
  readonly ownership?: ReadonlyArray<ResourceOwnership>;
  readonly volumes?: readonly VolumeInfo[];
  readonly shutdownObservation?: ServiceShutdownObservation;
  readonly idle?: boolean;
  readonly storageMarker?: EngineIdentity;
}) => {
  const destroyCalls: AppPlanBase[] = [];
  const calls: string[] = [];
  const removalAttempts: Array<{ readonly service: string; readonly containerId: string | undefined }> = [];
  const removedVolumes: string[] = [];
  const evidenceScopes: Array<ProviderId | undefined> = [];
  const appliedPlanReads: Array<ProviderId | undefined> = [];
  const routeRemovals: string[] = [];
  const statusReads: string[] = [];
  const cleanupRoots: string[] = [];
  const published: LandoEvent[] = [];
  let appliedPlan = input.appliedPlan;
  const volumes = new Map(input.volumes?.map((volume) => [volume.ref.store, volume]));
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    getStatus: Effect.sync(() => {
      statusReads.push("lando");
      return { state: input.idle ? ("idle" as const) : ("running" as const) };
    }),
    ...(input.idle
      ? {
          readEngineIdentity: Effect.sync(() => input.storageMarker),
          ensureReady: Effect.die("stop must not launch the runtime"),
        }
      : {}),
    list: (_filter: ListFilter) => Effect.succeed([]),
    listVolumes: () => Effect.sync(() => [...volumes.values()]),
    bringDown: (target: { readonly app: string; readonly plan?: AppPlanBase }, options: BringDownOptions) =>
      Effect.sync((): BringDownOutcome => {
        if (target.plan !== undefined) destroyCalls.push(target.plan);
        const observations =
          input.shutdownObservation === undefined
            ? {}
            : { shutdownObservations: [input.shutdownObservation] };
        if (options.containers === "stop") {
          calls.push("stop");
          return {
            kind: "stopped",
            containers: Object.keys(target.plan?.services ?? {}).map((service) => ({
              service: ServiceName.make(service),
              containerId: `container-${service}`,
              action: "stopped" as const,
            })),
            ...observations,
          };
        }
        calls.push(`destroy(volumes:${options.volumes})`);
        if (options.removeState) appliedPlan = undefined;
        if (options.volumes) volumes.clear();
        return { kind: "removed", containers: [], volumesRemoved: { data: 0, cache: 0 }, ...observations };
      }),
    bringDownObserved: (service: ServiceRuntimeInfo, containers: ContainerDisposition) =>
      Effect.sync(() => {
        calls.push(`${containers}ObservedService:${service.service}`);
        removalAttempts.push({
          service: String(service.service),
          containerId: service.containerId,
        });
        return {
          service: service.service,
          action: containers === "stop" ? ("stopped" as const) : ("removed" as const),
          ...(input.shutdownObservation === undefined
            ? {}
            : { shutdownObservations: [input.shutdownObservation] }),
        };
      }),
    removeVolume: (ref: VolumeRef) =>
      Effect.sync(() => {
        const removed = volumes.delete(ref.store);
        removedVolumes.push(ref.store);
        return { outcome: removed ? ("removed" as const) : ("absent" as const) };
      }),
    cleanupOwnedResources: (root: AbsolutePath, options: OwnedResourcesCleanupOptions) =>
      Effect.sync(() => {
        calls.push(`cleanupOwnedResources(volumes:${options.volumes})`);
        if (options.volumes) volumes.clear();
        cleanupRoots.push(root);
        return {
          servicesRemoved: [ServiceName.make("owned-web")],
          networksRemoved: 0,
          volumesRemoved: { data: 0, cache: 0 },
        };
      }),
  };
  const readAppliedPlan = () => Effect.sync(() => appliedPlan);
  const registry = makeTestRuntimeProviderRegistry({
    appliedPlansFor: (root, { providerId: scope } = {}) => {
      appliedPlanReads.push(scope);
      return Effect.succeed(
        appliedPlan !== undefined &&
          appliedPlan.identity?.appRoot === root &&
          (scope === undefined || scope === appliedPlan.provider)
          ? [appliedPlan]
          : [],
      );
    },
    list: Effect.succeed([providerId, otherProviderId]),
    select: (target?: AppPlanBase | ProviderId) =>
      Effect.succeed({
        ...provider,
        id: typeof target === "string" ? target : (target?.provider ?? provider.id),
      }),
    // Only teardown scopes evidence to the selected provider.
    divergent: {
      resolveAppliedPlan: readAppliedPlan,
      resolveTeardownEvidence: (root: AbsolutePath) =>
        Effect.gen(function* () {
          const scope = yield* TeardownProvider;
          evidenceScopes.push(scope);
          if (appliedPlan !== undefined && appliedPlan.identity?.appRoot === root) {
            return scope === undefined || scope === appliedPlan.provider
              ? { kind: "applied" as const, plan: appliedPlan }
              : { kind: "absent" as const };
          }
          const groups = (input.orphans ?? []).filter(
            (group) =>
              group.services.some((service) => service.appRoot === root) ||
              group.volumes.some((volume) => volume.identity?.ownerRoot === root),
          );
          if (groups.length > 0) return { kind: "orphans" as const, groups };
          if (input.ownership !== undefined) return { kind: "owned" as const, ownership: input.ownership };
          return { kind: "absent" as const };
        }),
    },
    resourceOwnership: () => Effect.succeed(undefined),
    observeRuntime: Effect.succeed([]),
  });
  const router = RouterService.of({
    ...makeTestRouterService(),
    removeRoutes: (owner) =>
      Effect.sync(() => {
        calls.push(`withdrawOwnerRoutes:${owner.id}`);
        routeRemovals.push(String(owner.id));
      }),
  });
  const layer = Layer.mergeAll(
    emptySnapshotsLayer,
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: dataRoot,
        userCacheRoot: join(dataRoot, "cache"),
        userConfRoot: join(dataRoot, "conf"),
        systemPluginRoot: join(dataRoot, "sys"),
        env: {},
        platform: "linux",
      }),
    ),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.fail(invalidLandofile),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: () => Effect.die("desired planning must not run unless a pending start needs it"),
      }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry as never),
    Layer.succeed(RouterService, router),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEventSchema)(event)) published.push(event);
          }),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
  );
  return {
    layer,
    listVolumes: provider.listVolumes,
    readAppliedPlan,
    calls,
    destroyCalls,
    removalAttempts,
    removedVolumes,
    evidenceScopes,
    appliedPlanReads,
    routeRemovals,
    statusReads,
    cleanupRoots,
    published,
  };
};

const withTempRoot = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-stop-at-root-")));
  await Bun.write(join(root, ".lando.yml"), "name: stop-at-root\n");
  try {
    return await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("stopAppAtRoot", () => {
  test("poweroff finds the recorded project's receipt before its host hook", async () => {
    await withTempRoot(async (invocationRoot) => {
      await withTempRoot(async (root) => {
        const file = join(root, ".lando.yml");
        await Bun.write(
          file,
          'name: stop-at-root\nevents:\n  pre-stop:\n    - service: ":host"\n      cmd: echo inert\n',
        );
        const landofile = await Effect.runPromise(loadLandofileFile(file));
        const base = planAt(root);
        const config = {
          ...base,
          metadata: { ...base.metadata, source: file },
          services: { [web.name]: web },
        };
        const plan = withProjectEvents(makeExecutableAppPlanFixture(config), landofile.document.events ?? {});
        const harness = makeHarness({ appliedPlan: makeAppliedAppPlanFixture(config) });
        const store = makeTestStateStore().service;
        const invocation = await pinProjectApprovalRoot(invocationRoot);
        const reads: Array<{ readonly root: string; readonly mayPrompt: boolean | undefined }> = [];
        const discover = Effect.gen(function* () {
          const pin = yield* ProjectApprovalRootPin;
          if (pin === undefined) return yield* Effect.die("Missing recorded project pin");
          const selected = yield* Effect.promise(() => verifyNativeProjectRootPin(pin));
          reads.push({ root: selected.root, mayPrompt: (yield* ProjectApprovalPrompt)?.allowed });
          return landofile;
        });
        const shellCalls: string[] = [];
        const invalidCall = () => Effect.die("Unexpected host dispatch");
        const stop = stopAppAtRoot(root, { providerId }, "poweroff").pipe(
          Effect.provide(projectApprovalLayer()),
          Effect.provideService(StateStore, store),
          Effect.provideService(LandofileService, LandofileService.of({ discover })),
          Effect.provideService(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })),
          Effect.provideService(ProjectApprovalRootPin, invocation),
          Effect.provideService(ProjectApprovalPrompt, { allowed: true }),
          Effect.provideService(ToolingEngine, ToolingEngine.of({ id: "sentry", run: invalidCall })),
          Effect.provideService(
            ShellRunner,
            ShellRunner.of({
              exec: (command) =>
                Effect.sync(() => {
                  shellCalls.push(command);
                  return { exitCode: 0, stdout: "", stderr: "" };
                }),
              run: invalidCall,
              runScript: invalidCall,
              interactive: invalidCall,
            }),
          ),
          Effect.provide(testEnvironmentResolverLayer),
          Effect.provide(harness.layer),
        );

        const refusal = await Effect.runPromise(Effect.flip(stop));
        expect(refusal._tag).toBe("HostApprovalRequiredError");
        expect(shellCalls).toEqual([]);
        expect(harness.calls).not.toContain("stop");

        await Effect.runPromise(
          admitProjectHostCode(landofile).pipe(
            Effect.provide(PluginRegistryLayer.layer),
            Effect.provideService(StateStore, store),
          ),
        );
        expect((await Effect.runPromise(stop)).outcome).toBe("stopped");
        expect(shellCalls).toEqual(["echo inert"]);
        expect(reads).toEqual([
          { root, mayPrompt: false },
          { root, mayPrompt: false },
        ]);
        expect((await verifyNativeProjectRootPin(invocation)).root).toBe(invocationRoot);
      });
    });
  });

  test("stops an applied plan at an existing root and withdraws its routes", async () => {
    await withTempRoot(async (root) => {
      const base = planAt(root);
      const applied = makeAppliedAppPlanFixture({
        ...base,
        services: { [web.name]: web },
        primaryService: base.primaryService,
      });
      const harness = makeHarness({ appliedPlan: applied });
      const result = await Effect.runPromise(stopAppAtRoot(root).pipe(Effect.provide(harness.layer)));
      expect(result.outcome).toBe("stopped");
      expect(result.containers).toEqual([
        { service: web.name, containerId: "container-web", action: "stopped" },
      ]);
      expect(harness.calls).toContain("stop");
      expect(harness.destroyCalls).toEqual([applied]);
      expect(harness.routeRemovals).toEqual(["stop-at-root"]);
      expect(harness.statusReads).toEqual(["lando"]);
    });
  });

  test("stops orphan containers at a missing root and keeps them and named volumes", async () => {
    await withTempRoot(async (parent) => {
      const root = join(parent, "gone");
      const harness = makeHarness({ orphans: [orphanGroup(root, ["appserver", "database"])] });
      const result = await Effect.runPromise(stopAppAtRoot(root).pipe(Effect.provide(harness.layer)));
      expect(result.outcome).toBe("stopped");
      expect(harness.removalAttempts).toEqual([
        { service: "appserver", containerId: "container-appserver" },
        { service: "database", containerId: "container-database" },
      ]);
      expect(harness.removedVolumes).toEqual([]);
      expect(harness.routeRemovals).toEqual(["orphan-app"]);
      expect(harness.statusReads).toEqual([]);
    });
  });

  test("leaves idle orphan containers untouched while stopping an app", async () => {
    await withTempRoot(async (parent) => {
      const root = join(parent, "gone");
      const base = orphanGroup(root, ["running"]);
      const group: AppliedOrphanGroup = {
        ...base,
        services: [
          ...base.services,
          {
            app: base.appId,
            appRoot: AbsolutePath.make(root),
            service: ServiceName.make("exited"),
            providerId,
            status: "exited",
            containerId: "container-exited",
            publications: { status: "unknown" },
          },
        ],
      };
      const harness = makeHarness({ orphans: [group] });
      const result = await Effect.runPromise(stopAppAtRoot(root).pipe(Effect.provide(harness.layer)));
      expect(result.outcome).toBe("stopped");
      expect(result.servicesStopped).toEqual(["running"]);
      expect(harness.removalAttempts).toEqual([{ service: "running", containerId: "container-running" }]);
      expect(harness.routeRemovals).toEqual(["orphan-app"]);
    });
  });

  test("leaves owned resources alone at a root with no applied plan", async () => {
    await withTempRoot(async (root) => {
      const harness = makeHarness({ ownership: [ownershipAt(root)] });
      const result = await Effect.runPromise(stopAppAtRoot(root).pipe(Effect.provide(harness.layer)));
      expect(result).toMatchObject({ outcome: "unchanged", servicesStopped: [] });
      expect(harness.cleanupRoots).toEqual([]);
      expect(harness.routeRemovals).toEqual(["owned-app"]);
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test.each([
    { name: "an ownership record", orphans: false },
    { name: "an observed retained volume", orphans: true },
  ])("selected stop treats a destroyed app with $name like one that never started", async ({ orphans }) => {
    await withTempRoot(async (root) => {
      const retained: VolumeInfo = {
        ref: { app: AppId.make("owned-app"), store: "data" },
        identity: {
          coordinationKey: "lando:owned-app:data",
          nativeName: "lando-owned-app--web--storage--data",
          generation: "generation-1",
          ownerRoot: AbsolutePath.make(root),
          origin: "created",
        },
      };
      const harness = makeHarness({
        ownership: [ownershipAt(root)],
        ...(orphans
          ? { orphans: [{ providerId, appId: AppId.make("owned-app"), services: [], volumes: [retained] }] }
          : {}),
      });

      const result = await Effect.runPromise(
        stopAppAtRoot(root, { services: [web.name] }).pipe(Effect.provide(harness.layer)),
      );

      expect(result).toEqual({
        app: "owned-app",
        outcome: "unchanged",
        servicesStopped: [],
        servicesKeptRunning: [],
      });
      expect(harness.calls).toEqual([]);
      expect(harness.removalAttempts).toEqual([]);
    });
  });

  test("selected stop refuses containers that no applied state describes", async () => {
    await withTempRoot(async (root) => {
      const harness = makeHarness({ orphans: [orphanGroup(root, ["web"])] });

      const result = await Effect.runPromise(
        stopAppAtRoot(root, { services: [web.name] }).pipe(Effect.provide(harness.layer), Effect.flip),
      );

      expect(result).toMatchObject({ _tag: "AppResolveError", detail: "provider-resources" });
      expect(harness.removalAttempts).toEqual([]);
    });
  });

  test("reports unchanged for an absent root without loading desired config or touching a provider", async () => {
    await withTempRoot(async (root) => {
      const harness = makeHarness({});
      const result = await Effect.runPromise(stopAppAtRoot(root).pipe(Effect.provide(harness.layer)));
      expect(result).toEqual({ app: basename(root), outcome: "unchanged", servicesStopped: [] });
      expect(harness.destroyCalls).toEqual([]);
      expect(harness.removalAttempts).toEqual([]);
      expect(harness.statusReads).toEqual([]);
      expect(harness.appliedPlanReads).toEqual([]);
      expect(harness.published).toEqual([]);
    });
  });

  test("scopes every evidence read to the requested provider", async () => {
    await withTempRoot(async (root) => {
      const harness = makeHarness({ appliedPlan: planAt(root, otherProviderId) });
      const result = await Effect.runPromise(
        stopAppAtRoot(root, { providerId }).pipe(Effect.provide(harness.layer)),
      );
      expect(result.outcome).toBe("unchanged");
      expect(harness.destroyCalls).toEqual([]);
      expect(harness.evidenceScopes).toEqual([providerId]);
    });
  });

  test("waits for a concurrent holder of the same root lock before resolving evidence", async () => {
    await withTempRoot(async (root) => {
      const harness = makeHarness({});
      const held = await Deferred.make<void>().pipe(Effect.runPromise);
      const release = await Deferred.make<void>().pipe(Effect.runPromise);
      const waiting = await Deferred.make<void>().pipe(Effect.runPromise);
      const events = Layer.succeed(
        EventService,
        EventService.of({
          publish: (event) =>
            Effect.suspend(() => {
              if (Schema.is(LandoEventSchema)(event) && event._tag === "lock.wait")
                return Deferred.succeed(waiting, undefined).pipe(Effect.asVoid);
              return Effect.void;
            }),
          subscribe: () => Stream.die("not used"),
          subscribeQueue: Effect.die("not used"),
          waitFor: () => Effect.die("not used"),
          subscribeWithHistory: () => Effect.never,
          waitForAny: () => Effect.die("not used"),
          query: () => Effect.succeed([]),
        }),
      );
      const layer = Layer.merge(harness.layer, events);
      const holder = Effect.runFork(
        withAppMutationLock(
          { kind: "user", id: root, root },
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.provideService(HeldAppLockKeys, new Set()), Effect.provide(layer)),
      );
      await Deferred.await(held).pipe(Effect.runPromise);
      try {
        const stop = Effect.runFork(stopAppAtRoot(root).pipe(Effect.provide(layer)));
        await Deferred.await(waiting).pipe(Effect.timeout("10 seconds"), Effect.runPromise);
        expect(harness.evidenceScopes).toEqual([]);
        await Deferred.succeed(release, undefined).pipe(Effect.runPromise);
        const result = await Effect.runPromise(Fiber.join(stop));
        expect(result.outcome).toBe("unchanged");
        expect(harness.evidenceScopes).toEqual([undefined]);
      } finally {
        await Effect.runPromise(Fiber.interrupt(holder));
      }
    });
  });

  test.each([
    { kind: "applied", writers: ["stop"], services: ["web"] },
    { kind: "idle-applied", writers: [], services: [] },
    { kind: "orphans", writers: ["stopObservedService:web", "cleanupAppWorkers"], services: ["web"] },
    { kind: "owned", writers: [], services: [] },
    { kind: "absent", writers: [], services: [] },
    { kind: "foreign-app", writers: [], services: [] },
    { kind: "foreign-provider", writers: [], services: [] },
    { kind: "unavailable-engine", writers: [], services: [] },
    { kind: "poweroff-unavailable-engine", writers: [], services: [] },
  ])(
    "checks identity before stopping a missing-root unfinished start and keeps its data ($kind)",
    async ({ kind, writers, services }) => {
      await withTempRoot(async (root) => {
        const idle = kind === "idle-applied";
        const plan = acceleratedPlanAt(root);
        const identity = idle ? podmanStorage("unix:///run/podman.sock").identity : undefined;
        const appliedPlan = appliedPlanRecord({
          ...plan,
          ...(identity === undefined ? {} : { engineIdentity: identity }),
        });
        const app = {
          kind: "user" as const,
          id:
            kind === "absent"
              ? AppId.make(basename(root))
              : kind === "foreign-app"
                ? AppId.make("foreign-app")
                : plan.id,
          root: plan.root,
        };
        const startPlan = {
          ...plan,
          id: app.id,
          provider: kind === "foreign-provider" ? otherProviderId : plan.provider,
          fileSync: plan.fileSync.map((entry) => ({ ...entry, session: { ...entry.session, app } })),
        };
        const applied = idle || kind === "applied" || kind === "foreign-app" || kind === "foreign-provider";
        const observation =
          kind === "applied" || kind === "orphans"
            ? ({
                appId: app.id,
                providerId,
                service: web.name,
                containerId: "container-web",
                status: "exited",
                exitCode: 137,
                oomKilled: false,
              } satisfies ServiceShutdownObservation)
            : undefined;
        const targetNames = startPlan.fileSync.flatMap(({ session }) =>
          session.target._tag === "volume" ? [session.target.name] : [],
        );
        expect(targetNames).toHaveLength(1);
        const volumes: VolumeInfo[] = ["database-data", ...targetNames].map((name) => ({
          ref: { app: app.id, store: name },
          identity: {
            coordinationKey: `test:${name}`,
            nativeName: name,
            generation: `first:${name}`,
            ownerRoot: app.root,
            origin: "created",
          },
        }));
        const harness = makeHarness({
          volumes,
          idle,
          ...(identity === undefined ? {} : { storageMarker: identity }),
          ...(applied ? { appliedPlan } : {}),
          ...(observation === undefined ? {} : { shutdownObservation: observation }),
          ...(kind === "orphans" ? { orphans: [{ ...orphanGroup(root, ["web"], app.id), volumes }] } : {}),
          ...(kind === "owned" ? { ownership: [{ ...ownershipAt(root), appIds: [app.id] }] } : {}),
        });
        const paths = makeLandoPaths({ userDataRoot: dataRoot, env: {}, platform: "linux" });
        const workerDirs = [
          paths.hostProxyRunDir(app.id, app.root),
          paths.agentRelayRunDir("ssh", app.id, app.root),
          paths.agentRelayRunDir("gpg", app.id, app.root),
        ];
        for (const directory of workerDirs) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await writeFile(join(directory, "credentials"), "stale", { mode: 0o600 });
        }
        const workerRecord = join(paths.hostProxyRunDir(app.id, app.root), "worker.json");
        const sessions = startPlan.fileSync.map(({ session }) => ({
          ...session,
          ref: FileSyncSessionRef.make(`${session.service}-${session.mountKey}`),
          spec: session,
          status: "running" as const,
          lastUpdatedAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
        }));
        const engine = {
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(
            kind !== "unavailable-engine" && kind !== "poweroff-unavailable-engine",
          ),
          listSessions: (filter: { readonly app?: { readonly id?: string; readonly root?: string } }) =>
            Effect.sync(() => {
              harness.calls.push("verifyJournal");
              return sessions.filter(
                (session) =>
                  filter.app === undefined ||
                  (session.app.id === filter.app.id && session.app.root === filter.app.root),
              );
            }),
          flushSession: () => Effect.die("Missing roots must not flush file-sync sessions"),
          terminateSession: (ref: FileSyncSessionRef) =>
            Effect.sync(() => {
              harness.calls.push(`terminate:${ref}`);
            }),
        };
        const layer = Layer.mergeAll(
          harness.layer,
          Layer.succeed(PrivateFileAccessService, {
            enforce: async () => undefined,
            verify: async (path) => {
              if (path === workerRecord) harness.calls.push("cleanupAppWorkers");
            },
          }),
          Layer.succeed(FileSyncResolver, {
            candidates: [],
            select: () => Effect.succeed(undefined),
            acquire: () => Effect.succeed(engine),
          }),
        );
        const begin = beginOrResumeAcceleratedStart(startPlan, app);
        await Effect.runPromise(
          (identity === undefined
            ? begin
            : withTeardownStorage({ providerId: startPlan.provider, identity }, begin)
          ).pipe(
            Effect.flatMap((pending) =>
              pending.advance("record-sessions").pipe(Effect.andThen(pending.advance("record-apply-intent"))),
            ),
            Effect.provide(layer),
          ),
        );
        await rm(root, { recursive: true, force: true });
        const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(layer)));
        expect(before.pending?.targets.map((target) => target.volumeName)).toEqual(targetNames);
        if (idle) expect(before.pending?.engineIdentity).toEqual(identity);

        const poweroff = kind === "poweroff-unavailable-engine";
        const stopped = await Effect.runPromise(
          stopAppAtRoot(root, poweroff ? { providerId } : {}, poweroff ? "poweroff" : "root").pipe(
            Effect.provide(layer),
            Effect.result,
          ),
        );
        if (
          kind === "foreign-app" ||
          kind === "foreign-provider" ||
          kind === "unavailable-engine" ||
          poweroff
        ) {
          expect(stopped).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "FileSyncStopError", sessionRef: app.id },
          });
          if ((kind === "unavailable-engine" || poweroff) && stopped._tag === "Failure") {
            expect(stopped.failure.remediation).toContain("run the same command again");
          }
          expect(harness.calls).toEqual([]);
          expect((await Effect.runPromise(readJournal(app).pipe(Effect.provide(layer)))).pending).toEqual(
            before.pending,
          );
          return;
        }
        if (stopped._tag === "Failure") throw stopped.failure;
        const result = stopped.success;

        expect(result).toMatchObject({
          app: String(app.id),
          outcome: idle ? "unchanged" : "stopped",
          servicesStopped: services,
          ...(idle ? { runtimeState: "idle" } : {}),
        });
        expect(result.shutdownObservations).toEqual(observation === undefined ? undefined : [observation]);
        expect(harness.calls).toEqual([
          "verifyJournal",
          ...writers,
          "cleanupAppWorkers",
          `withdrawOwnerRoutes:${app.id}`,
          "terminate:web-app-mount",
        ]);
        expect(harness.destroyCalls).toEqual(kind === "applied" ? [appliedPlan] : []);
        if (idle) expect(harness.statusReads).toEqual(["lando"]);
        if (kind === "absent") expect(harness.statusReads).toEqual([]);
        for (const directory of workerDirs)
          await expect(stat(join(directory, "credentials"))).rejects.toMatchObject({ code: "ENOENT" });
        const after = await Effect.runPromise(readJournal(app).pipe(Effect.provide(layer)));
        expect(after.pending).toEqual(before.pending);
        expect(await Effect.runPromise(harness.listVolumes())).toEqual(volumes);
        expect(harness.removedVolumes).toEqual([]);
        expect(await Effect.runPromise(harness.readAppliedPlan())).toEqual(applied ? appliedPlan : undefined);
      });
    },
  );
  test.each([
    { kind: "applied", rootExists: false },
    { kind: "orphans", rootExists: false },
    { kind: "orphans", rootExists: true },
    { kind: "owned", rootExists: true },
  ] as const)(
    "selected stop refuses an unfinished start before touching writers ($kind, root exists: $rootExists)",
    async ({ kind, rootExists }) => {
      await withTempRoot(async (root) => {
        const plan = acceleratedPlanAt(root);
        const app = { kind: "user" as const, id: plan.id, root: plan.root };
        const harness = makeHarness({
          ...(kind === "applied" ? { appliedPlan: appliedPlanRecord(plan) } : {}),
          ...(kind === "orphans" ? { orphans: [orphanGroup(root, ["web"], app.id)] } : {}),
          ...(kind === "owned" ? { ownership: [{ ...ownershipAt(root), appIds: [app.id] }] } : {}),
        });
        const layer = Layer.mergeAll(
          harness.layer,
          Layer.succeed(FileSyncResolver, {
            candidates: [],
            select: () => Effect.succeed(undefined),
            acquire: () => Effect.succeed({ ...TestFileSyncEngine, id: "mutagen" }),
          }),
        );
        await Effect.runPromise(
          beginOrResumeAcceleratedStart(plan, app, [web.name]).pipe(Effect.asVoid, Effect.provide(layer)),
        );
        if (!rootExists) await rm(root, { recursive: true, force: true });
        const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(layer)));

        const stopped = await Effect.runPromise(
          stopAppAtRoot(root, { services: [web.name] }).pipe(Effect.provide(layer), Effect.result),
        );

        expect(stopped).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStopError" } });
        if (stopped._tag === "Failure") expect(stopped.failure.remediation).toContain("`lando start -s web`");
        expect(harness.calls).toEqual([]);
        expect(harness.destroyCalls).toEqual([]);
        expect(harness.removalAttempts).toEqual([]);
        expect(harness.cleanupRoots).toEqual([]);
        expect((await Effect.runPromise(readJournal(app).pipe(Effect.provide(layer)))).pending).toEqual(
          before.pending,
        );
      });
    },
  );
});
