import { join } from "node:path";
import { makeLandoPaths } from "@lando/core/paths";
import {
  AbsolutePath,
  type AppPlan,
  type AppliedAppPlan,
  PluginManifest,
  PortablePath,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/core/schema";
import {
  type AppPlanner,
  type ApplyOptions,
  BuildOrchestrator,
  type CacheService,
  type ConfigService,
  EventService,
  type FileSystem,
  type GlobalAppService,
  type LandoEvent,
  PluginRegistry,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  SecretStore,
  type ServiceSelector,
} from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import * as AppCacheService from "@lando/engine/cache/service";
import * as GlobalAppServiceLayer from "@lando/engine/global-app/service";
import * as LandoConfigService from "@lando/engine/services/config";
import * as EnvironmentValueResolverLayer from "@lando/engine/services/environment-value-resolver";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { RedactionService } from "@lando/redaction/service";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { PathsService } from "@lando/sdk/services";
import { makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Layer, Queue, Schema, Stream } from "effect";

import { testStateStoreLayer } from "./landofile-layer.ts";
import { makeLegacyServiceTypeFake } from "./legacy-service-type.ts";

export interface Harness {
  readonly dataRoot: string;
  readonly layer: Layer.Layer<
    | import("@lando/sdk/services").StateStore
    | import("@lando/sdk/services").EnvironmentValueResolver
    | AppPlanner
    | BuildOrchestrator
    | CacheService
    | ConfigService
    | EventService
    | FileSystem
    | GlobalAppService
    | PluginRegistry
    | PathsService
    | PrivateFileAccessService
    | RuntimeProviderRegistry,
    import("@lando/sdk/errors").ConfigError | import("@lando/sdk/errors").PluginManifestError
  >;
  readonly applyCalls: Array<{
    readonly plan: AppPlan;
    readonly options: ApplyOptions;
    readonly environments: Readonly<Record<string, Readonly<Record<string, string>>>>;
  }>;
  readonly inspectCalls: Array<{ readonly target: ServiceSelector }>;
  readonly events: Array<LandoEvent>;
  readonly operations: Array<"build" | "apply">;
  readonly selectedProviders: string[];
}

const providerId = ProviderId.make("docker");
const fakeServiceType = makeLegacyServiceTypeFake({
  id: "lando",
  toServicePlan: ({ name, service, appRoot, provider = ProviderId.make("lando"), metadata }) =>
    makeServicePlanFixture({
      name: ServiceName.make(name),
      type: "lando",
      provider,
      artifact: { kind: "ref", ref: "lando-global-service:test" },
      environment: service.environment ?? {},
      workingDirectory: PortablePath.make("/app"),
      mounts: [
        {
          type: "bind",
          source: AbsolutePath.make(appRoot),
          target: PortablePath.make("/app"),
          readOnly: false,
          excludes: [],
          includes: [],
          realization: "passthrough",
          role: "app",
        },
      ],
      endpoints: [
        { kind: "published", protocol: "http", port: 8080, name: "http", publication: { hostPort: 8080 } },
      ],
      metadata: { ...metadata, resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt) },
    }),
});

export const makeHarness = async (
  dataRoot: string,
  moduleRoot: string,
  serviceIds: ReadonlyArray<string> = ["traefik"],
): Promise<Harness> => {
  const modulePath = join(moduleRoot, "fake-global-service.mjs");
  await Bun.write(
    modulePath,
    'import { Effect } from "effect";\nexport default Effect.succeed({ type: "lando", home: false });\n',
  );
  const manifest = Schema.decodeSync(PluginManifest)({
    name: "@lando/fake-global-ensure",
    version: "1.0.0",
    api: 4,
    contributes: {
      serviceTypes: [fakeServiceType.id],
      globalServices: serviceIds.map((id) => ({ id, module: modulePath, enabledByDefault: true })),
    },
  });
  const applyCalls: Harness["applyCalls"] = [];
  const inspectCalls: Harness["inspectCalls"] = [];
  const events: Harness["events"] = [];
  const operations: Harness["operations"] = [];
  const selectedProviders: string[] = [];
  const observed = new Map<string, ServiceRuntimeInfo>();
  let recordedPlan: AppliedAppPlan | undefined;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(providerId),
    capabilities: { ...TestRuntimeProvider.capabilities, sharedCrossAppNetwork: true },
    appliedPlans: Effect.sync(() => (recordedPlan === undefined ? [] : [recordedPlan])),
    list: (filter) =>
      Effect.sync(() =>
        [...observed.values()].filter((service) => filter.app === undefined || service.app === filter.app),
      ),
    apply: (plan, options) =>
      Effect.gen(function* () {
        operations.push("apply");
        const resolve = options.resolveServiceEnvironment;
        const environments = Object.fromEntries(
          yield* Effect.forEach(Object.values(plan.services), (service) =>
            (resolve === undefined
              ? Effect.sync(() =>
                  Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(service.environment),
                )
              : resolve(service)
            ).pipe(Effect.map((environment) => [service.name, environment] as const)),
          ),
        );
        applyCalls.push({ plan, options, environments });
        recordedPlan = appliedPlanRecord(options.recordedPlan ?? plan);
        for (const service of Object.values(plan.services)) {
          observed.set(String(service.name), {
            app: plan.id,
            appRoot: plan.root,
            service: service.name,
            providerId: plan.provider,
            containerId: `fixture-${service.name}-${applyCalls.length}`,
            labels: {
              "dev.lando.app": plan.id,
              "dev.lando.app-root": plan.root,
              ...(plan.identity?.dataRoot === undefined
                ? {}
                : { "dev.lando.data-root": plan.identity.dataRoot }),
              "dev.lando.service": service.name,
            },
            status: "running" as const,
            lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
            publications: {
              status: "present",
              bindings: [{ port: 8080, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 8080 }],
            },
          });
        }
        return { changed: true };
      }),
    inspect: (target) => {
      inspectCalls.push({ target });
      return Effect.suspend(() => {
        const service = observed.get(String(target.service));
        return service === undefined
          ? Effect.die(`Fixture inspected unapplied service ${target.service}`)
          : Effect.succeed(service);
      });
    },
  };
  const pluginRegistry = PluginRegistry.of({
    list: Effect.succeed([manifest]),
    load: () => Effect.succeed(manifest),
    loadServiceType: () => Effect.succeed(fakeServiceType),
    loadServiceFeature: (id: string) =>
      id === fakeServiceType.testFeature.id
        ? Effect.succeed(fakeServiceType.testFeature)
        : Effect.die(`unexpected service feature ${id}`),
    loadAppFeature: () => Effect.die("not used"),
  });
  const layer = Layer.mergeAll(
    PrivateFileAccessService.layer,
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: dataRoot,
        userCacheRoot: join(dataRoot, "cache"),
        userConfRoot: process.env.LANDO_USER_CONF_ROOT ?? join(dataRoot, "conf"),
        systemPluginRoot: join(dataRoot, "sys"),
        env: {},
        platform: "linux",
      }),
    ),
    testStateStoreLayer,
    LandoConfigService.layer,
    AppCacheService.layer,
    BunFileSystem.layer,
    GlobalAppServiceLayer.layer.pipe(
      Layer.provide(Layer.mergeAll(LandoConfigService.layer, BunFileSystem.layer)),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        subscribe: () => Stream.empty,
        subscribeQueue: Queue.unbounded<LandoEvent>(),
        waitFor: () => Effect.never,
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(PluginRegistry, pluginRegistry),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        readAppliedPlanStrict: ({ id, provider }) =>
          Effect.sync(() =>
            recordedPlan?.id === id && recordedPlan.provider === provider ? recordedPlan : undefined,
          ),
        resolveAppliedPlan: (root) =>
          Effect.sync(() => (recordedPlan?.root === root ? recordedPlan : undefined)),
        resolveTeardownEvidence: (root) =>
          Effect.sync(() =>
            recordedPlan?.root === root
              ? { kind: "applied" as const, plan: recordedPlan, provider }
              : { kind: "absent" as const },
          ),
        appliedPlansFor: (root) => Effect.sync(() => (recordedPlan?.root === root ? [recordedPlan] : [])),
        list: Effect.succeed([providerId]),
        select: (plan) =>
          Effect.sync(() => {
            selectedProviders.push(typeof plan === "object" ? String(plan.provider) : (plan ?? "default"));
            return provider;
          }),
      }),
    ),
    Layer.succeed(
      SecretStore,
      SecretStore.of({
        id: "ensure-global-test",
        get: () => Effect.succeed("resolved-global-token"),
        has: () => Effect.succeed(true),
        list: Effect.succeed(["GLOBAL_TOKEN"]),
      }),
    ),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (plan) =>
          Effect.sync(() => {
            operations.push("build");
            return { plan, artifacts: new Map() };
          }),
        buildApp: () => Effect.void,
      }),
    ),
    AppPlannerLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(PluginRegistry, pluginRegistry),
          AppCacheService.layer,
          LandoConfigService.layer,
          Layer.succeed(
            PathsService,
            makeLandoPaths({
              userDataRoot: dataRoot,
              userCacheRoot: join(dataRoot, "cache"),
              userConfRoot: process.env.LANDO_USER_CONF_ROOT ?? join(dataRoot, "conf"),
              systemPluginRoot: join(dataRoot, "sys"),
              env: {},
              platform: "linux",
            }),
          ),
        ),
      ),
    ),
  );
  const resolvedLayer = Layer.mergeAll(
    layer,
    EnvironmentValueResolverLayer.layer.pipe(
      Layer.provide(Layer.mergeAll(layer, RedactionService.layer.pipe(Layer.provide(layer)))),
    ),
  );
  return { dataRoot, layer: resolvedLayer, applyCalls, inspectCalls, events, operations, selectedProviders };
};
