import { describe, expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ProviderInternalError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  PluginManifest,
  ProviderId,
  type RoutePlan,
  type ServiceContainerChange,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  type AppNetworkReconcile,
  AppPlanner,
  BuildOrchestrator,
  EventService,
  GlobalAppService,
  type LandoEvent,
  PathsService,
  PluginRegistry,
  type ProviderError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";

import { withGlobalMutation } from "../../src/global-app/placement.ts";
import { ensureGlobalServicesRunning } from "../../src/operations/ensure-global-services.ts";
import { applyGlobalServiceGroups } from "../../src/operations/global-service-groups.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

const metadata = { runtime: 4 as const, resolvedAt: DateTime.makeUnsafe(0), source: "rejoin-test" };
const lando = ProviderId.make("lando");
const traefik = ServiceName.make("traefik");
const mailpit = ServiceName.make("mailpit");

const routerManifest = Schema.decodeUnknownSync(PluginManifest)({
  name: "@lando/proxy-traefik",
  version: "4.0.0",
  api: 4,
  contributes: {
    routerServices: [
      {
        id: "traefik",
        module: "./router.ts",
        defaultFor: { platform: ["linux", "darwin", "win32"] },
        requires: { globalServices: ["traefik"] },
      },
    ],
  },
});

const routedUserApp = (root: string): AppPlanBase => {
  const web = ServiceName.make("web");
  const route: RoutePlan = {
    hostname: "shop.lndo.site",
    priority: 100,
    scheme: "http",
    service: web,
    backend: { service: web, protocol: "http", port: 80 },
  };
  return makeAppPlanFixture({
    id: AppId.make("shop"),
    name: "shop",
    slug: "shop",
    root: AbsolutePath.make(root),
    provider: lando,
    router: { enabled: true, id: "traefik" },
    routes: [route],
    services: { [web]: makeServicePlanFixture({ name: web }) },
    metadata,
  });
};

interface FixtureOptions {
  readonly applyAction?: ServiceContainerChange["action"] | "unreported";
  readonly reconcileResult?: Effect.Effect<AppNetworkReconcile, ProviderError>;
  readonly serviceNames?: ReadonlyArray<ServiceName>;
}

const makeFixture = (options: FixtureOptions = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "lando-router-rejoin-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const globalRoot = AbsolutePath.make(join(dir, "global"));
  const shopRoot = join(dir, "shop");
  mkdirSync(globalRoot, { recursive: true });
  mkdirSync(shopRoot, { recursive: true });

  const serviceNames = options.serviceNames ?? [traefik, mailpit];
  const serviceMap = Object.fromEntries(
    serviceNames.map((name) => [
      name,
      makeServicePlanFixture({
        name,
        readiness: {
          kind: "command",
          command: ["true"],
          intervalSeconds: 0,
          timeoutSeconds: 1,
          retries: 1,
        },
      }),
    ]),
  );
  const globalPlan: AppPlan = makeExecutableAppPlanFixture({
    id: AppId.make("global"),
    name: "global",
    slug: "global",
    root: globalRoot,
    provider: lando,
    services: serviceMap,
    metadata,
  });
  const shop = routedUserApp(shopRoot);

  const steps: string[] = [];
  const events: LandoEvent[] = [];
  const activeLocks = new Set<string>();
  const lockLog: string[] = [];
  const warningLocks: ReadonlyArray<string>[] = [];

  const testStore = makeTestStateStore();
  const stateStore = StateStore.of({
    ...testStore.service,
    withLock: (key, body, lockOptions) =>
      testStore.service.withLock(
        key,
        Effect.sync(() => {
          activeLocks.add(key);
          lockLog.push(`lock:${key}`);
        }).pipe(
          Effect.andThen(body),
          Effect.ensuring(
            Effect.sync(() => {
              activeLocks.delete(key);
              lockLog.push(`unlock:${key}`);
            }),
          ),
        ),
        lockOptions,
      ),
  });

  const paths = makeLandoPaths({
    userDataRoot: join(dir, "data"),
    userConfRoot: join(dir, "conf"),
    userCacheRoot: join(dir, "cache"),
    systemPluginRoot: join(dir, "plugins"),
    env: {},
    platform: "linux",
  });

  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: lando,
    capabilities: { ...TestRuntimeProvider.capabilities, appNetworkAttach: true },
    getStatus: Effect.succeed({ state: "running" }),
    appliedPlans: Effect.sync(() => {
      steps.push("appliedPlans");
      return [appliedPlanRecord(shop), appliedPlanRecord(globalPlan)];
    }),
    apply: (plan) =>
      Effect.sync(() => {
        steps.push(`apply:${Object.keys(plan.services).join(",")}`);
        if (options.applyAction === "unreported") return { changed: true };
        const action = options.applyAction ?? "created";
        return {
          changed: action !== "kept",
          services: Object.fromEntries(Object.keys(plan.services).map((name) => [name, { action }])),
        };
      }),
    inspect: (target) =>
      Effect.sync(() => ({
        app: target.app,
        service: target.service,
        providerId: lando,
        status: "running" as const,
        publications: { status: "unknown" as const },
        containerId: `cid-${target.service}`,
      })),
    exec: (target) =>
      Effect.sync(() => {
        steps.push(`readiness:${target.service}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    reconcileAppNetworks: (target, apps, aliases) =>
      Effect.sync(() => {
        steps.push(`reconcile:${target.service}:${apps.map((a) => a.id).join(",")}:${aliases.join(",")}`);
      }).pipe(Effect.andThen(options.reconcileResult ?? Effect.succeed({ failed: [] }))),
  };

  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([lando]),
    select: () => Effect.succeed(provider),
    resolveAppliedPlan: () => Effect.succeed(globalPlan),
    readAppliedPlanStrict: () => Effect.succeed(globalPlan),
  });

  const layer = Layer.mergeAll(
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    testEnvironmentResolverLayer,
    Layer.succeed(PathsService, paths),
    Layer.succeed(StateStore, stateStore),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          Effect.sync(() => {
            events.push(event);
            if (event._tag === "message.warn") warningLocks.push([...activeLocks]);
          }),
        subscribe: () => Stream.die("unused"),
        subscribeQueue: Effect.die("unused"),
        waitFor: () => Effect.never,
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed([routerManifest]),
        declaredProviderCapabilities: () => provider.capabilities,
        load: () => Effect.die("unused"),
        loadServiceType: () => Effect.die("unused"),
        loadServiceFeature: () => Effect.die("unused"),
        loadAppFeature: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: () => Effect.succeed({ ...globalPlan, valueModel: 1 as const }),
      }),
    ),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (plan) => Effect.succeed({ plan, artifacts: new Map() }),
        buildApp: () => Effect.void,
      }),
    ),
    Layer.succeed(
      GlobalAppService,
      GlobalAppService.of({
        id: "global",
        providerId: Effect.succeed(lando),
        root: Effect.succeed(globalRoot),
        paths: Effect.succeed({
          root: globalRoot,
          distLandofile: AbsolutePath.make(join(globalRoot, ".lando.dist.yml")),
          userLandofile: AbsolutePath.make(join(globalRoot, ".lando.yml")),
        }),
        ensureRoot: Effect.void,
        ensureUserLandofile: Effect.succeed({
          path: AbsolutePath.make(join(globalRoot, ".lando.yml")),
          created: false,
        }),
        ensureRunning: () => Effect.die("unused"),
        regenerateDist: () =>
          Effect.succeed({
            path: AbsolutePath.make(join(globalRoot, ".lando.dist.yml")),
            status: "unchanged",
            serviceIds: [],
          }),
      }),
    ),
  );

  return { globalPlan, provider, stateStore, layer, steps, events, lockLog, warningLocks };
};

describe("router container app-network rejoin", () => {
  test.each([
    { action: "created" as const, service: "traefik", rejoins: true },
    { action: "replaced" as const, service: "traefik", rejoins: true },
    { action: "unreported" as const, service: "traefik", rejoins: true },
    { action: "kept" as const, service: "traefik", rejoins: false },
    { action: "started" as const, service: "traefik", rejoins: false },
    { action: "created" as const, service: "mailpit", rejoins: false },
  ])(
    "ensureGlobalServicesRunning rejoins=$rejoins when $service is $action",
    async ({ action, service, rejoins }) => {
      const f = makeFixture({ applyAction: action });
      await Effect.runPromise(
        ensureGlobalServicesRunning({ services: [service] }).pipe(Effect.provide(f.layer)),
      );
      const reconciles = f.steps.filter((s) => s.startsWith("reconcile:"));
      expect(reconciles).toEqual(rejoins ? ["reconcile:traefik:shop:shop.lndo.site"] : []);
      if (!rejoins) {
        expect(f.steps.filter((s) => s === "appliedPlans")).toEqual([]);
      }
    },
  );

  test("ensureGlobalServicesRunning rejoins after apply and before readiness", async () => {
    const f = makeFixture({ applyAction: "replaced" });
    await Effect.runPromise(
      ensureGlobalServicesRunning({ services: ["traefik"] }).pipe(Effect.provide(f.layer)),
    );
    expect(f.steps).toEqual([
      "apply:traefik",
      "appliedPlans",
      "reconcile:traefik:shop:shop.lndo.site",
      "readiness:traefik",
    ]);
  });

  test("ensureGlobalServicesRunning warns outside the leaf lock without failing when rejoin fails", async () => {
    const f = makeFixture({
      applyAction: "replaced",
      reconcileResult: Effect.fail(
        new ProviderInternalError({
          providerId: lando,
          operation: "reconcileAppNetworks",
          message: "Podman socket closed.",
          remediation: "Run `lando doctor`.",
        }),
      ),
    });
    const result = await Effect.runPromise(
      ensureGlobalServicesRunning({ services: ["traefik"] }).pipe(Effect.provide(f.layer)),
    );
    expect(result.servicesStarted).toHaveLength(1);
    const warnings = f.events.filter((e) => e._tag === "message.warn");
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "LANDO_ROUTER_APP_NETWORK_FAILED",
        context: { owner: "global" },
      }),
    ]);
    expect(f.warningLocks).toEqual([[]]);
  });

  test("ensureGlobalServicesRunning does not deadlock when caller holds the router mutation lock", async () => {
    const f = makeFixture({ applyAction: "replaced" });
    await Effect.runPromise(
      f.stateStore
        .withLock("proxy-traefik-route-reload", ensureGlobalServicesRunning({ services: ["traefik"] }), {
          wait: "operation",
          resource: "the router configuration",
        })
        .pipe(Effect.provide(f.layer)),
    );
    expect(f.steps).toContain("reconcile:traefik:shop:shop.lndo.site");
    expect(f.lockLog).toEqual([
      "lock:proxy-traefik-route-reload",
      "lock:router-app-networks",
      "unlock:router-app-networks",
      "unlock:proxy-traefik-route-reload",
    ]);
  });

  test.each([
    { action: "created" as const, target: traefik, rejoins: true },
    { action: "replaced" as const, target: traefik, rejoins: true },
    { action: "unreported" as const, target: traefik, rejoins: true },
    { action: "kept" as const, target: traefik, rejoins: false },
    { action: "started" as const, target: traefik, rejoins: false },
    { action: "created" as const, target: mailpit, rejoins: false },
  ])(
    "applyGlobalServiceGroups rejoins=$rejoins when $target is $action",
    async ({ action, target, rejoins }) => {
      const f = makeFixture({ applyAction: action });
      const targetPlan = f.globalPlan.services[target];
      if (targetPlan === undefined) throw new Error(`missing service ${target}`);
      await Effect.runPromise(
        withGlobalMutation(
          Effect.gen(function* () {
            const prepared = yield* prepareProvider(f.provider);
            return yield* applyGlobalServiceGroups(
              f.globalPlan,
              {
                provider: prepared,
                services: [targetPlan],
                options: { reconcile: false },
              },
              (p) => Effect.succeed({ plan: p, artifacts: new Map() }),
            );
          }),
        ).pipe(Effect.provide(f.layer)),
      );
      const reconciles = f.steps.filter((s) => s.startsWith("reconcile:"));
      expect(reconciles).toEqual(rejoins ? ["reconcile:traefik:shop:shop.lndo.site"] : []);
      if (!rejoins) {
        expect(f.steps.filter((s) => s === "appliedPlans")).toEqual([]);
      }
    },
  );

  test("applyGlobalServiceGroups warns on partial failure without failing the group", async () => {
    const f = makeFixture({
      applyAction: "replaced",
      reconcileResult: Effect.succeed({
        failed: [{ network: "lando-shop", reason: "connect refused." }],
      }),
    });
    const traefikPlan = f.globalPlan.services[traefik];
    if (traefikPlan === undefined) throw new Error("missing traefik");
    const outcome = await Effect.runPromise(
      withGlobalMutation(
        Effect.gen(function* () {
          const prepared = yield* prepareProvider(f.provider);
          return yield* applyGlobalServiceGroups(
            f.globalPlan,
            {
              provider: prepared,
              services: [traefikPlan],
              options: { reconcile: false },
            },
            (p) => Effect.succeed({ plan: p, artifacts: new Map() }),
          );
        }),
      ).pipe(Effect.provide(f.layer)),
    );
    expect(outcome.failures).toEqual([]);
    const warnings = f.events.filter((e) => e._tag === "message.warn");
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "LANDO_ROUTER_APP_NETWORK_FAILED",
        context: { owner: "global", networks: "lando-shop" },
      }),
    ]);
    expect(f.warningLocks).toEqual([[]]);
  });

  test("applyGlobalServiceGroups still rejoins the router group when a sibling group fails", async () => {
    const f = makeFixture({ applyAction: "replaced" });
    const traefikPlan = f.globalPlan.services[traefik];
    const mailpitPlan = f.globalPlan.services[mailpit];
    if (traefikPlan === undefined || mailpitPlan === undefined) throw new Error("missing services");
    const outcome = await Effect.runPromise(
      withGlobalMutation(
        Effect.gen(function* () {
          const prepared = yield* prepareProvider(f.provider);
          return yield* applyGlobalServiceGroups(
            f.globalPlan,
            {
              provider: prepared,
              services: [traefikPlan, mailpitPlan],
              options: { reconcile: false },
            },
            (p) =>
              Object.hasOwn(p.services, mailpit)
                ? Effect.fail(new Error("mailpit build failed"))
                : Effect.succeed({ plan: p, artifacts: new Map() }),
          );
        }),
      ).pipe(Effect.provide(f.layer)),
    );
    expect(outcome.failures).toHaveLength(1);
    expect(f.steps).toEqual(["apply:traefik", "appliedPlans", "reconcile:traefik:shop:shop.lndo.site"]);
  });
});
