import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ProxyApplyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  GlobalConfig,
  type PluginManifest,
  ProviderId,
  type RoutePlan,
  ServiceName,
  type ServiceRunObservation,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  ConfigService,
  type ContainerDisposition,
  FileSystem,
  GlobalAppService,
  PathsService,
  PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
  type ServiceRuntimeFields,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  makeTestRouterService,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { makeGlobalAppService } from "../global-app/service.ts";
import * as BunFileSystem from "../services/file-system.ts";
import { globalLifecyclePlan } from "./global-lifecycle-plan.ts";
import { makeTestStateStore } from "./state-store.ts";

export const makeGlobalLifecycleFixture = (
  directory: string,
  manifests: ReadonlyArray<PluginManifest> = [],
) => {
  const root = AbsolutePath.make(join(directory, "global"));
  const providerId = ProviderId.make("lando");
  const planFor = (names: ReadonlyArray<string>) => globalLifecyclePlan(root, names);
  const containers = new Map<string, ServiceRuntimeInfo>();
  const missingOverrides = new Map<string, Partial<ServiceRuntimeFields> | ServiceRunObservation>();
  const removed: string[] = [];
  const stopped: string[] = [];
  const published: string[][] = [];
  const publishedRoutes: Array<ReadonlyArray<RoutePlan>> = [];
  const planned: Array<Parameters<AppPlanner["Service"]["plan"]>[0]> = [];
  let applied: AppliedAppPlan | undefined;
  let consumers: ReadonlyArray<AppliedAppPlan> = [];
  let online = true;
  let failRoutes = false;
  const baseProvider = makeTestRuntimeProvider();
  let capabilities = baseProvider.capabilities;
  const plans = () => [...(applied === undefined ? [] : [applied]), ...consumers];
  const inventory = (): ReadonlyArray<ServiceRuntimeInfo> => [
    ...Object.values(applied?.services ?? {}).map(
      (service): ServiceRuntimeInfo =>
        containers.get(service.name) ?? {
          app: AppId.make("global"),
          appRoot: root,
          providerId,
          service: service.name,
          status: "absent",
          publications: { status: "missing" },
          mounts: { status: "missing" },
          ...missingOverrides.get(service.name),
        },
    ),
    ...[...containers.values()].filter((row) => row.app !== AppId.make("global")),
  ];
  const provider = {
    ...baseProvider,
    id: "lando",
    get capabilities() {
      return capabilities;
    },
    isAvailable: Effect.sync(() => online),
    getStatus: Effect.sync(() => ({ state: online ? ("running" as const) : ("idle" as const) })),
    appliedPlans: Effect.sync(plans),
    appliedStateInventory: Effect.sync(() => ({ plans: plans(), unreadable: [] })),
    list: () => Effect.sync(inventory),
    inspect: (target: Parameters<typeof baseProvider.inspect>[0]) =>
      Effect.sync((): ServiceRuntimeInfo => {
        const observed = inventory().find((row) => row.app === target.app && row.service === target.service);
        if (observed !== undefined) return observed;
        const plan = plans().find((entry) => entry.id === target.app);
        return {
          app: target.app,
          service: target.service,
          providerId,
          ...(plan === undefined ? {} : { appRoot: plan.root }),
          status: "absent",
          publications: { status: "missing" },
          mounts: { status: "missing" },
        };
      }),
    bringDownObserved: (row: ServiceRuntimeInfo, disposition: ContainerDisposition) =>
      Effect.sync(() => {
        const current = containers.get(row.service);
        const containerId = row.containerId;
        if (containerId === undefined || current?.containerId !== containerId)
          return { service: row.service, action: "absent" as const };
        if (disposition === "stop") {
          if (current.status !== "running")
            return { service: row.service, containerId, action: "already-stopped" as const };
          const { health: _health, healthCheckedAt: _checkedAt, parked: _parked, ...fields } = current;
          containers.set(row.service, { ...fields, status: "exited", publications: { status: "missing" } });
          stopped.push(String(row.service));
          return { service: row.service, containerId, action: "stopped" as const };
        }
        containers.delete(row.service);
        removed.push(String(row.service));
        return { service: row.service, containerId, action: "removed" as const };
      }),
    ensureReady: Effect.die("Policy operations must not initialize providers"),
    bringDown: () => Effect.die("Selected cleanup must retain applied state and volumes"),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    appliedStateInventory: () => provider.appliedStateInventory,
    appliedPlansFor: () => Effect.sync(plans),
    readAppliedPlanStrict: ({ id, provider }) =>
      Effect.sync(() => plans().find((plan) => plan.id === id && plan.provider === provider)),
    resolveAppliedPlan: () => Effect.sync(() => applied),
    resolveTeardownEvidence: () =>
      Effect.sync(() =>
        applied === undefined ? { kind: "absent" as const } : { kind: "applied" as const, plan: applied },
      ),
  });
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    defaultProviderId: "lando",
    userDataRoot: directory,
  });
  const configService = ConfigService.of({
    load: Effect.succeed(config),
    get: (key) => Effect.succeed(config[key]),
  });
  const state = makeTestStateStore();
  const base = Layer.mergeAll(
    state.layer,
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    Layer.succeed(ConfigService, configService),
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: directory,
        userConfRoot: join(directory, "conf"),
        userCacheRoot: join(directory, "cache"),
        systemPluginRoot: join(directory, "plugins"),
        env: {},
        platform: "linux",
      }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed(manifests),
        declaredProviderCapabilities: () => provider.capabilities,
        load: () => Effect.die("unused plugin load"),
        loadServiceType: () => Effect.die("unused service-type load"),
        loadServiceFeature: () => Effect.die("unused feature load"),
        loadAppFeature: () => Effect.die("unused app-feature load"),
      }),
    ),
    Layer.succeed(RouterService, {
      ...makeTestRouterService(),
      applyRoutes: (routes, owner) =>
        Effect.suspend(() => {
          if (failRoutes)
            return Effect.fail(
              new ProxyApplyError({
                message: "Router unavailable",
                app: owner.id,
                proxyId: "test",
                remediation: "Retry route publication",
              }),
            );
          published.push(routes.map((route) => String(route.service)));
          publishedRoutes.push(routes);
          return Effect.succeed({ app: owner.id, appliedRoutes: routes, authorities: [] });
        }),
    }),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: (landofile) =>
          Effect.sync(() => {
            planned.push(landofile);
            return { ...planFor(Object.keys(landofile.document.services ?? {})), valueModel: 1 as const };
          }),
      }),
    ),
  );
  const global = Layer.effect(
    GlobalAppService,
    Effect.gen(function* () {
      return makeGlobalAppService(configService, yield* FileSystem);
    }),
  ).pipe(Layer.provide(base));
  const layer = Layer.merge(base, global);
  return {
    root,
    layer,
    state,
    provider,
    registry,
    containers,
    missingOverrides,
    removed,
    stopped,
    published,
    publishedRoutes,
    planned,
    planFor,
    inventory,
    setApplied: (plan: AppPlanBase) => {
      applied = appliedPlanRecord(plan);
    },
    setOnline: (value: boolean) => {
      online = value;
    },
    setFailRoutes: (value: boolean) => {
      failRoutes = value;
    },
    setCapabilities: (value: typeof capabilities) => {
      capabilities = value;
    },
    setConsumers: (value: ReadonlyArray<AppPlanBase>) => {
      consumers = value.map(appliedPlanRecord);
    },
    startContainer: (plan: AppPlanBase, name: string) =>
      containers.set(name, {
        app: plan.id,
        appRoot: plan.root,
        providerId: plan.provider,
        service: ServiceName.make(name),
        containerId: `${plan.id}-${name}`,
        status: "running",
        publications: { status: "present", bindings: [] },
        mounts: { status: "present", mounts: [] },
      }),
  };
};
