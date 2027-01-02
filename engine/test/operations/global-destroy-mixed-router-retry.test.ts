import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleContainerRuntimeProvider } from "@lando/container-runtime/container-provider";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { makeResourceOwnershipStore, noPlanErrorFactory } from "@lando/container-runtime/provider-assembly";
import { ProxyError } from "@lando/sdk/errors";
import { AbsolutePath, type AppliedAppPlan, ServiceName, noVolumesRemoved } from "@lando/sdk/schema";
import { GlobalAppService, PathsService, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  makeServicePlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Layer } from "effect";
import * as GlobalAppRuntime from "../../src/global-app/runtime.ts";
import { globalDestroy } from "../../src/operations/global-destroy.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

test.each([
  { routerId: "traefik", serviceId: "traefik", recordedRouter: undefined, expectedWithdrawal: "host-files" },
  {
    routerId: "traefik",
    serviceId: "traefik",
    recordedRouter: undefined,
    expectedWithdrawal: "host-files",
    purge: true,
  },
  { routerId: "custom", serviceId: "gateway", recordedRouter: "custom", expectedWithdrawal: "host-files" },
  {
    routerId: "external",
    serviceId: "traefik",
    recordedRouter: undefined,
    expectedWithdrawal: "normal",
  },
  { routerId: "other", serviceId: "other", recordedRouter: "custom", expectedWithdrawal: "normal" },
  {
    routerId: "normal-only",
    serviceId: "normal-only",
    recordedRouter: "normal-only",
    expectedWithdrawal: "normal",
    hostFilesUnsupported: true,
  },
] as const)(
  "mixed global destroy retries withdrawal with the $routerId router (purge=$purge)",
  async ({ routerId, serviceId, recordedRouter, expectedWithdrawal, hostFilesUnsupported, purge }) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-mixed-windows-router-")));
    try {
      const root = AbsolutePath.make(join(base, "global"));
      await mkdir(root);
      const global = await globalTeardownHarness(base);
      const plan = globalPlanAt(root);
      const providerId = plan.provider;
      const service = ServiceName.make(serviceId);
      const endpoint = "unix:///fixture.sock";
      const original = podmanStorage(endpoint).identity;
      const current = podmanStorage(endpoint, true);
      let applied: AppliedAppPlan | undefined = {
        ...plan,
        engineIdentity: current.identity,
        services: { [service]: makeServicePlanFixture({ name: service, provider: providerId }) },
        ...(recordedRouter === undefined
          ? {}
          : {
              router: { enabled: true, id: recordedRouter },
              requires: { globalServices: [service] },
            }),
      };
      const state = makeTestStateStore();
      const plugin = makePluginStateStore(state.service, root, {
        enforce: async () => undefined,
        verify: async () => undefined,
      });
      const storeFor = (engine: typeof original | undefined) =>
        makeResourceOwnershipStore(providerId, plugin, engine, {});
      const store = storeFor(original);
      await Effect.runPromise(store.prepare(applied));
      await Effect.runPromise(storeFor(current.identity).prepare(applied));

      const fixture = Layer.effect(
        RuntimeProviderRegistry,
        Effect.gen(function* () {
          const registry = yield* RuntimeProviderRegistry;
          const provider = yield* registry.select(providerId);
          const ctx = { providerId, env: {}, remediation: "Reconnect the fixture store." };
          const api = {
            request: ({ path, method }: { readonly path: string; readonly method: string }) =>
              path === current.path && method === "GET"
                ? Effect.succeed(current.response)
                : method === "GET"
                  ? Effect.succeed({ status: 404, body: "" })
                  : Effect.die("restart must reject before native dispatch"),
          };
          const marker = makePodmanStorageIdentity(api, endpoint, ctx);
          const { operations } = assembleContainerRuntimeProvider({
            providerId,
            providerName: "fixture Podman",
            ctx,
            api,
            podmanStorage: marker,
            engineIdentity: current.identity,
            platform: "win32",
            capabilities: provider.capabilities,
            dialect: { pull: libpodPullDialect, wait: libpodWaitDialect, volumeCreationLabels: () => ({}) },
            appliedState: {
              store: plugin,
              load: () => Effect.sync(() => applied),
              persist: () => Effect.die("destroy does not write a new plan"),
              remove: () => Effect.die("native restart does not remove plans"),
              noPlanError: noPlanErrorFactory({ ...ctx, implementer: "fixture Podman" }),
            },
          });
          return makeTestRuntimeProviderRegistry({
            base: registry,
            appliedPlansFor: () => Effect.sync(() => (applied === undefined ? [] : [applied])),
            resolveAppliedPlan: () => Effect.sync(() => applied),
            readAppliedPlanStrict: () => Effect.sync(() => applied),
            resourceOwnership: () => store.summary(root),
            select: () =>
              Effect.succeed({
                ...provider,
                readEngineIdentity: Effect.succeed(current.identity),
                list: () =>
                  Effect.sync(() =>
                    applied === undefined
                      ? []
                      : [
                          {
                            app: plan.id,
                            appRoot: root,
                            providerId,
                            service,
                            containerId: "running-router",
                            status: "running",
                            publications: { status: "unknown" },
                            labels: {
                              "dev.lando.app": plan.id,
                              "dev.lando.app-root": root,
                              "dev.lando.service": service,
                            },
                          },
                        ],
                  ),
                restart: operations.restart,
                bringDown: () =>
                  Effect.sync(() => {
                    applied = undefined;
                    return { kind: "removed", containers: [], volumesRemoved: noVolumesRemoved };
                  }),
                cleanupOwnedResources: operations.cleanupOwnedResources,
              }),
          });
        }),
      ).pipe(Layer.provideMerge(Layer.merge(makeHarness({}).layer, global.layer)));
      const runtime = GlobalAppRuntime.layer.pipe(Layer.provideMerge(fixture));
      const records = Layer.succeed(EngineRecords, {
        groups: () => store.load(root).pipe(Effect.map((record) => record?.groups)),
        forget: ({ current, root, appIds }) => storeFor(current).forgetUnverifiedStorageRecords(root, appIds),
        observe: Effect.die("not used"),
      });
      const broken = new ProxyError({
        proxyId: routerId,
        message: "Fixture route write failed.",
        remediation: "Retry.",
      });
      let writable = false;
      let saved = true;
      const withdrawals: string[] = [];
      const restart = Effect.flatMap(
        GlobalAppService,
        (app) => app.restartRunningService?.(service) ?? Effect.die("runtime reload missing"),
      );
      const router = Layer.effect(
        RouterService,
        Effect.gen(function* () {
          const app = yield* GlobalAppService;
          const write = (mode: string) =>
            Effect.suspend(() => {
              withdrawals.push(mode);
              if (!writable) return Effect.fail(broken);
              saved = false;
              return Effect.void;
            });
          const { removeRouteFiles: _hostOnly, ...router } = makeTestRouterService();
          return RouterService.of({
            ...router,
            id: routerId,
            removeRoutes: () =>
              Effect.gen(function* () {
                yield* write("normal");
                if (expectedWithdrawal === "normal") return;
                yield* restart.pipe(
                  Effect.provideService(GlobalAppService, app),
                  Effect.catch((cause) =>
                    Effect.fail(
                      new ProxyError({
                        proxyId: routerId,
                        message: "Fixture Windows reload failed.",
                        remediation: "Retry.",
                        cause,
                      }),
                    ),
                  ),
                );
              }),
            ...(hostFilesUnsupported ? {} : { removeRouteFiles: () => write("host-files") }),
            reconcileAppNetworks: Effect.sync(() => {
              expect(applied).toBeUndefined();
              withdrawals.push("networks");
              return undefined;
            }),
          });
        }),
      ).pipe(Layer.provideMerge(runtime));
      const run = () =>
        Effect.runPromise(
          globalDestroy({ providerId, purge: purge === true }).pipe(
            Effect.updateService(PathsService, (paths) => ({ ...paths, platform: "win32" as const })),
            Effect.provide(Layer.merge(router, records)),
            Effect.result,
          ),
        );

      expect(await run()).toMatchObject({ _tag: "Failure", failure: broken });
      expect(applied).toBeDefined();
      expect(saved).toBe(true);
      expect((await Effect.runPromise(store.load(root)))?.groups).toHaveLength(2);
      if (expectedWithdrawal === "host-files") {
        const control = await Effect.runPromise(restart.pipe(Effect.provide(runtime), Effect.result));
        expect(control).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "GlobalAppError",
            operation: "restartRunningService",
            cause: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
          },
        });
      }
      writable = true;
      const retry = await run();
      expect(retry).toMatchObject({ _tag: "Success", success: { servicesDestroyed: [service] } });
      expect(saved).toBe(false);
      const remaining = await Effect.runPromise(store.load(root));
      if (purge) {
        expect(remaining?.groups.map(({ engine }) => engine?.fingerprint)).toEqual([original.fingerprint]);
      } else {
        expect(remaining).toBeUndefined();
      }
      expect(withdrawals).toEqual([expectedWithdrawal, expectedWithdrawal, "networks"]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
