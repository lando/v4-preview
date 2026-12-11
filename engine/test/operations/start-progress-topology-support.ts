import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import type { EventError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type LandoEvent, LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import {
  AbsoluteContainerPath,
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  type AppliedAppPlan,
  AppliedAppPlan as AppliedAppPlanSchema,
  LoadScopedLandofile,
  type ProviderCapabilities,
  ProviderId,
  type ServicePlan,
  appIdentityKey,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  type ApplyOptions,
  type BuildAppOptions,
  type BuildOptions,
  BuildOrchestrator,
  type DataMover,
  EventService,
  type FileSyncEngine,
  LandofileService,
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  SecretStore,
  type SecretStoreShape,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import {
  type AppliedStateSource,
  TestRouterService,
  TestRuntimeProvider,
  type TestRuntimeProviderRegistryOverrides,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { applyTreeId } from "../../src/operations/start-progress.ts";
import * as EnvironmentValueResolverLayer from "../../src/services/environment-value-resolver.ts";
import { makeEnvSecretStore } from "../../src/services/secret-store.ts";
import { terminateOwnedHostProxyWorkersInRoot } from "../../src/subsystems/host-proxy/worker-ownership.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { admitPublishedEvent } from "../_support/event-service-double.ts";
import * as TestLandofileLayers from "../services/landofile-layer.ts";
import * as BunShellRunner from "../shell-runner.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";

const providerId = ProviderId.make("lando");

type RegistryMember<K extends keyof RuntimeProviderRegistry["Service"]> =
  RuntimeProviderRegistry["Service"][K];
/** Applied-state overrides accept any plan a test holds; the registry double records its applied view. */
type AppliedStateOverride<K extends keyof TestRuntimeProviderRegistryOverrides> = NonNullable<
  TestRuntimeProviderRegistryOverrides[K]
>;

const capabilities: ProviderCapabilities = {
  ...TestRuntimeProvider.capabilities,
  fileSyncTargets: "prepared-volume",
  multiServiceApply: true,
  hostReachability: "emulated",
  bindMounts: true,
  bindMountPerformance: "native",
  hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] },
};

import * as BunFileSystem from "../../src/services/file-system.ts";
export const web: ServicePlan = makeServicePlanFixture({
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "server.js"],
  endpoints: [
    {
      kind: "published",
      port: 3000,
      protocol: "http",
      name: "http",
      publication: { hostPort: 3000 },
    },
  ],
});

const testAppRoot = mkdtempSync(join(tmpdir(), "lando-test-start-"));
process.once("exit", () => rmSync(testAppRoot, { recursive: true, force: true }));

export const plan: AppPlan = makeExecutableAppPlanFixture({
  id: AppId.make("test-start"),
  name: "test-start",
  slug: "test-start",
  root: AbsolutePath.make(testAppRoot),
  identity: {
    appRoot: AbsolutePath.make(testAppRoot),
    ownerKey: appIdentityKey("owner", testAppRoot),
    dataName: "test-start",
  },
  provider: providerId,
  primaryService: web.name,
  services: { [web.name]: web },
});

export const byTag = <T extends LandoEvent["_tag"]>(events: ReadonlyArray<LandoEvent>, tag: T) =>
  events.filter((event): event is Extract<LandoEvent, { readonly _tag: T }> => event._tag === tag);

export const startOwnedParentIds = (events: ReadonlyArray<LandoEvent>): ReadonlyArray<string> =>
  byTag(events, "task.tree.start")
    .map((event) => event.parentId)
    .filter((parentId) => parentId.startsWith("start-"));

/** Round-trips a plan through JSON the way provider applied state does, dropping Landofile events. */
export const appliedPlanRecord = (plan: AppPlanBase): AppliedAppPlan =>
  Schema.decodeUnknownSync(AppliedAppPlanSchema)(
    JSON.parse(
      JSON.stringify(
        Schema.encodeSync(AppliedAppPlanSchema)(
          "events" in plan ? (({ events: _events, ...record }) => record)(plan) : plan,
        ),
      ),
    ),
  );

export const makeHarness = (
  options: {
    readonly plannedApp?: AppPlan;
    readonly dataMoverLayer?: Layer.Layer<DataMover>;
    readonly globalServiceIds?: ReadonlyArray<string>;
    /**
     * When omitted, placement uses `resolveAppliedPlan`. Pass `[]` to model no applied user app.
     */
    readonly appliedPlans?: ReadonlyArray<AppliedStateSource>;
    readonly providerOverrides?: Partial<RuntimeProviderShape>;
    readonly selectProvider?: (target?: AppPlanBase | ProviderId) => Effect.Effect<RuntimeProviderShape>;
    readonly resolveAppliedPlan?: AppliedStateOverride<"resolveAppliedPlan">;
    readonly resolveTeardownEvidence?: AppliedStateOverride<"resolveTeardownEvidence">;
    readonly resourceOwnership?: RegistryMember<"resourceOwnership">;
    readonly readAppliedPlanStrict?: AppliedStateOverride<"readAppliedPlanStrict">;
    readonly stateStore?: ReturnType<typeof makeTestStateStore>;
    readonly applyEffect?: Effect.Effect<{ readonly changed: boolean }, ProviderUnavailableError>;
    /** Container-level outcome a fake apply reports; absent means the provider cannot report one. */
    readonly applyOutcome?: (
      plan: AppPlan,
      options: ApplyOptions,
    ) => import("@lando/sdk/services").ApplyResult | undefined;
    readonly apply?: RuntimeProviderShape["apply"];
    readonly destroyEffect?: Effect.Effect<void, ProviderUnavailableError>;
    readonly onRemoveRoutes?: () => void;
    readonly afterApplyRoutes?: Effect.Effect<void>;
    readonly onPrepareFileSync?: (plan: AppPlanBase) => void;
    readonly preparedFileSyncTargets?: (
      plan: AppPlanBase,
    ) => ReadonlyArray<import("@lando/sdk/schema").PreparedFileSyncTarget>;
    readonly onBuild?: (plan: AppPlanBase, options?: { readonly refresh?: boolean }) => void;
    readonly buildResult?: <P extends AppPlanBase>(plan: P) => P;
    readonly onBuildApp?: (plan: AppPlanBase, options?: { readonly force?: boolean }) => void;
    readonly onPublish?: (event: LandoEvent) => Effect.Effect<void, EventError>;
    readonly providerCanPrepareFileSync?: boolean;
    readonly providerCanInspectFileSync?: boolean;
    readonly appliedFileSyncState?: "missing" | "ordinary" | "accelerated" | "unknown";
    readonly persistAppliedFileSync?: boolean;
    readonly appliedFileSyncSessions?: ReadonlyArray<import("@lando/sdk/schema").FileSyncSessionSpec>;
    readonly fileSync?: typeof FileSyncEngine.Service;
    readonly secretStore?: SecretStoreShape;
    readonly onApply?: (
      plan: AppPlan,
      options?: ApplyOptions,
    ) => void | number | Effect.Effect<void, import("@lando/sdk/services").ProviderError>;
    readonly onStop?: (observed: ServiceRuntimeInfo) => void;
    readonly inspect?: RuntimeProviderShape["inspect"];
    readonly exec?: RuntimeProviderShape["exec"];
    readonly logs?: RuntimeProviderShape["logs"];
    readonly listVolumes?: RuntimeProviderShape["listVolumes"];
    readonly locateVolume?: RuntimeProviderShape["locateVolume"];
    readonly onVolumeLock?: (key: string) => void;
    readonly onDestroy?: (...args: Parameters<RuntimeProviderShape["bringDown"]>) => void;
    readonly quiesceRetainedFileSync?: RuntimeProviderShape["quiesceRetainedFileSync"];
    readonly disposeFileSyncTargets?: RuntimeProviderShape["disposeFileSyncTargets"];
  } = {},
) => {
  const redaction = makeRedactionService();
  const plannedApp = options.plannedApp ?? plan;
  const stateStore = options.stateStore ?? makeTestStateStore();
  const userDataRoot = mkdtempSync(join(tmpdir(), "lando-start-harness-"));
  onTestFinished(async () => {
    try {
      await Effect.runPromise(
        Effect.flatMap(PrivateFileAccessService, (privateFileAccess) =>
          terminateOwnedHostProxyWorkersInRoot(userDataRoot, { privateFileAccess }),
        ).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });
  const fixtureStore = StateStore.of({
    ...stateStore.service,
    withLock: (key, body) =>
      Effect.sync(() => options.onVolumeLock?.(key)).pipe(
        Effect.andThen(stateStore.service.withLock(key, body)),
      ),
  });
  const globalAdmission = makeGlobalAdmissionFixture({
    directory: userDataRoot,
    template: plannedApp,
    stateStore: fixtureStore,
    ids: options.globalServiceIds ?? [TestRouterService.id],
  });
  const events: LandoEvent[] = [];
  let signalApplyTreeStart = (): void => undefined;
  const applyTreeStarted = new Promise<void>((resolve) => {
    signalApplyTreeStart = resolve;
  });
  let appliedFileSyncState =
    options.providerCanInspectFileSync === false
      ? undefined
      : (options.appliedFileSyncState ??
        (options.providerCanPrepareFileSync === false ? undefined : "missing"));
  const apply =
    options.apply ??
    ((appliedPlan: AppPlan, applyOptions: ApplyOptions) =>
      Effect.forEach(
        Object.values(appliedPlan.services),
        (service) => applyOptions.resolveServiceEnvironment?.(service) ?? Effect.succeed(service.environment),
      ).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const result = options.onApply?.(appliedPlan, applyOptions);
            return Effect.isEffect(result) ? result : Effect.void;
          }),
        ),
        Effect.andThen(
          options.applyEffect ??
            Effect.sync(
              () => options.applyOutcome?.(appliedPlan, applyOptions) ?? { changed: true as const },
            ),
        ),
      ));
  const userProvider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    capabilities,
    ...options.providerOverrides,
    id: "lando",
    isAvailable: Effect.succeed(true),
    ...(appliedFileSyncState === undefined && options.providerOverrides?.inspectAppliedFileSync === undefined
      ? {}
      : {
          inspectAppliedFileSync:
            options.providerOverrides?.inspectAppliedFileSync ??
            (() =>
              Effect.succeed(
                appliedFileSyncState === "accelerated"
                  ? {
                      status: "accelerated" as const,
                      engineId: plannedApp.fileSync[0]?.engineId ?? "mutagen",
                      sessions:
                        options.appliedFileSyncSessions ?? plannedApp.fileSync.map(({ session }) => session),
                    }
                  : { status: appliedFileSyncState ?? "missing" },
              )),
        }),
    ...(options.providerCanPrepareFileSync === false
      ? {}
      : {
          prepareFileSyncTargets: (syncPlan: AppPlanBase) =>
            Effect.sync(() => {
              options.onPrepareFileSync?.(syncPlan);
              return {
                targets:
                  options.preparedFileSyncTargets?.(syncPlan) ??
                  syncPlan.fileSync.map(({ session }, index) => ({
                    session,
                    endpoint: {
                      _tag: "container" as const,
                      containerId: `sync-helper-${index}`,
                      path: AbsoluteContainerPath.make("/sync"),
                      volumeName:
                        session.target._tag === "volume" ? session.target.name : "unsupported-target",
                    },
                  })),
              };
            }),
        }),
    quiesceForFileSync: () => Effect.succeed({}),
    ...(options.quiesceRetainedFileSync === undefined
      ? {}
      : { quiesceRetainedFileSync: options.quiesceRetainedFileSync }),
    ...(options.disposeFileSyncTargets === undefined
      ? {}
      : { disposeFileSyncTargets: options.disposeFileSyncTargets }),
    apply: (appliedPlan, applyOptions) =>
      apply(appliedPlan, applyOptions).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (options.persistAppliedFileSync === true)
              appliedFileSyncState = appliedPlan.fileSync.length > 0 ? "accelerated" : "ordinary";
          }),
        ),
      ),
    inspect:
      options.inspect ??
      ((target) =>
        Effect.succeed<ServiceRuntimeInfo>({
          app: plannedApp.id,
          service: target.service,
          providerId,
          status: "running" as const,
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
          publications: {
            status: "present",
            bindings: [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 3000 }],
          },
        })),
    // Every planned service has a running container, as inspect reports.
    list:
      options.providerOverrides?.list ??
      ((filter) =>
        Effect.succeed(
          filter.app !== undefined && filter.app !== plannedApp.id
            ? []
            : Object.values(plannedApp.services).map(
                (service): ServiceRuntimeInfo => ({
                  app: plannedApp.id,
                  appRoot: plannedApp.identity?.appRoot ?? plannedApp.root,
                  service: service.name,
                  providerId: plannedApp.provider,
                  containerId: `cid-${String(service.name)}`,
                  status: "running",
                  publications: { status: "unknown" },
                }),
              ),
        )),
    bringDownObserved:
      options.providerOverrides?.bringDownObserved ??
      ((observed, containers) =>
        Effect.sync(() => {
          options.onStop?.(observed);
          return {
            service: observed.service,
            ...(observed.containerId === undefined ? {} : { containerId: observed.containerId }),
            action: containers === "stop" ? ("stopped" as const) : ("removed" as const),
          };
        })),
    bringDown: (target, destroyOptions) =>
      Effect.sync(() => options.onDestroy?.(target, destroyOptions)).pipe(
        Effect.andThen(options.destroyEffect ?? Effect.void),
        Effect.as(
          destroyOptions.containers === "stop"
            ? {
                kind: "stopped" as const,
                // Every planned service has a running container, as `list` reports, so stop stops each.
                containers: Object.values(target.plan?.services ?? {}).map((service) => ({
                  service: service.name,
                  containerId: `cid-${String(service.name)}`,
                  action: "stopped" as const,
                })),
              }
            : { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } },
        ),
      ),
    listVolumes: options.listVolumes ?? TestRuntimeProvider.listVolumes,
    locateVolume:
      options.locateVolume ??
      ((ref) =>
        Effect.succeed({
          coordinationKey: JSON.stringify(["endpoint:test", ref.store]),
          nativeName: ref.store,
          identity: {
            coordinationKey: JSON.stringify(["endpoint:test", ref.store]),
            nativeName: ref.store,
            generation: "00000000-0000-4000-8000-000000000001",
            ownerRoot: plannedApp.root,
            origin: "created",
          },
        })),
    execStream: options.providerOverrides?.execStream ?? (() => Stream.empty),
    // The harness stubs apply and reports every planned service running, so exec answers like one.
    exec: options.exec ?? (() => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })),
    logs: options.logs ?? (() => Stream.empty),
  };
  const provider = globalAdmission.wrapProvider(userProvider);
  // What a provider really hands back: a decoded record, never the planner's object, with no events.
  const resolveUserAppliedPlan =
    options.resolveAppliedPlan ?? (() => Effect.succeed(appliedPlanRecord(plannedApp)));
  const selectProvider = (target?: AppPlanBase | ProviderId) => {
    const select = options.selectProvider;
    return select === undefined
      ? Effect.succeed(provider)
      : select(target).pipe(Effect.map(globalAdmission.wrapProvider));
  };
  const runtimeProviderRegistry = makeTestRuntimeProviderRegistry({
    appliedStateInventory: () => Effect.succeed({ plans: options.appliedPlans ?? [], unreadable: [] }),
    readAppliedPlanStrict:
      options.readAppliedPlanStrict ??
      (({ id, provider }: Pick<AppPlan, "id" | "provider">) =>
        Effect.succeed(options.appliedPlans?.find((plan) => plan.id === id && plan.provider === provider))),
    // Both lookups answer from one applied state, so placement sees the app `resolveAppliedPlan` reports.
    appliedPlansFor: (root: AbsolutePath) =>
      Effect.gen(function* () {
        const persisted = (options.appliedPlans ?? []).filter((plan) => plan.identity?.appRoot === root);
        if (persisted.length > 0) return persisted;
        if (root === globalAdmission.root) {
          const global = globalAdmission.appliedPlan();
          return global === undefined ? [] : [global];
        }
        if (options.appliedPlans !== undefined) return [];
        const applied = yield* resolveUserAppliedPlan(root).pipe(Effect.orDie);
        return applied !== undefined && planAppIdentity(applied).appRoot === root ? [applied] : [];
      }),
    ...(options.resourceOwnership === undefined ? {} : { resourceOwnership: options.resourceOwnership }),
    list: Effect.succeed([providerId]),
    select: selectProvider,
    resolveAppliedPlan: (
      root: AbsolutePath,
      app?: Pick<AppRef, "kind" | "id">,
      lookup?: "ancestor" | "exact",
    ) =>
      root === globalAdmission.root
        ? Effect.sync(() => globalAdmission.appliedPlan())
        : resolveUserAppliedPlan(root, app, lookup),
    resolveTeardownEvidence:
      options.resolveTeardownEvidence ??
      ((root: AbsolutePath) =>
        resolveUserAppliedPlan(root).pipe(
          Effect.map((plan) =>
            plan === undefined ? { kind: "absent" as const } : { kind: "applied" as const, plan },
          ),
        )),
  });
  const layer = Layer.mergeAll(
    options.dataMoverLayer ?? emptySnapshotsLayer,
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    Layer.succeed(StateStore, fixtureStore),
    TestLandofileLayers.layerTransactionGuard,
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(
          LoadScopedLandofile.make({
            stage: "load-scoped",
            document: { name: plannedApp.name, services: {} },
            pendingSites: [],
            context: { appRoot: plannedApp.root, env: {} },
          }),
        ),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: (landofile, options) =>
          Effect.succeed(
            landofile.document.name === "global"
              ? globalAdmission.globalPlan
              : {
                  ...plannedApp,
                  valueModel: 1 as const,
                  identity: {
                    ...planAppIdentity(plannedApp),
                    dataName: options?.dataName ?? plannedApp.identity?.dataName ?? plannedApp.name,
                  },
                },
          ),
      }),
    ),
    Layer.succeed(RuntimeProviderRegistry, runtimeProviderRegistry),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          Schema.is(LandoEventSchema)(event)
            ? // The double reuses the production admission, so a repeated warning is refused here too.
              admitPublishedEvent(event).pipe(
                Effect.flatMap((admitted) =>
                  admitted
                    ? Effect.sync(() => {
                        events.push(event);
                        if (
                          event._tag === "task.tree.start" &&
                          event.parentId === applyTreeId(String(plannedApp.id))
                        ) {
                          signalApplyTreeStart();
                        }
                      }).pipe(Effect.andThen(options.onPublish?.(event) ?? Effect.void))
                    : Effect.void,
                ),
              )
            : Effect.die(new TypeError(`Unexpected event in start progress topology test: ${event._tag}`)),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...redaction,
      }),
    ),
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...TestRouterService,
        applyRoutes: (routes, owner) =>
          TestRouterService.applyRoutes(routes, owner).pipe(
            Effect.tap(() => options.afterApplyRoutes ?? Effect.void),
          ),
        removeRoutes: (owner) =>
          Effect.sync(() => options.onRemoveRoutes?.()).pipe(
            Effect.andThen(TestRouterService.removeRoutes(owner)),
          ),
      }),
    ),
    BunShellRunner.layer(() => {
      throw new TypeError("Interactive shell IO is not used by start progress topology tests.");
    }),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        // The orchestrator contract is generic over the plan it is handed; this double returns the
        // same plan kind it received so a desired plan stays desired through a build.
        build: <P extends AppPlanBase>(appPlan: P, buildOptions?: BuildOptions) =>
          Effect.sync(() => {
            options.onBuild?.(appPlan, buildOptions);
            return options.buildResult?.(appPlan) ?? appPlan;
          }),
        buildApp: <P extends AppPlanBase>(appPlan: P, buildAppOptions?: BuildAppOptions) =>
          Effect.sync(() => {
            options.onBuildApp?.(appPlan, buildAppOptions);
          }),
      }),
    ),
    EnvironmentValueResolverLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SecretStore, options.secretStore ?? makeEnvSecretStore()),
          Layer.succeed(RedactionService, redaction),
        ),
      ),
    ),
    ...(options.secretStore === undefined ? [] : [Layer.succeed(SecretStore, options.secretStore)]),
    ...(options.fileSync === undefined ? [] : [fileSyncEngineLayer(options.fileSync)]),
    globalAdmission.layer,
  );
  return {
    layer,
    events,
    applyTreeStarted,
    stateStore,
    runtimeProviderRegistry,
    selectProvider,
    userDataRoot,
    globalAdmission,
  };
};

export const runStart = (harness: ReturnType<typeof makeHarness>, plannedApp: AppPlan = plan) =>
  Effect.runPromise(
    startApp(
      {},
      {
        plan: plannedApp,
        root: plannedApp.root,
        app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
      },
    ).pipe(Effect.provide(harness.layer)),
  );

import { fileSyncEngineLayer } from "../file-sync-engine.ts";
import { makeGlobalAdmissionFixture } from "./global-admission-support.ts";
