import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { makePluginStateStore, stripHostProxyRunLando } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import { layer as makeProviderLayer, persistAppliedPlan } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { ConfigService, PathsService, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Exit, Layer, Schema } from "effect";
import { listServices } from "../../src/cli/commands/list.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("us586-verify-lando");

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "destroy-forgets-applied-plans.test",
  runtime: 4 as const,
};

const web: ServicePlan = {
  name: ServiceName.make("web"),
  type: "nginx",
  provider: providerId,
  artifact: { kind: "ref", ref: "nginx:alpine" },
  command: ["nginx"],
  environment: {},
  mounts: [],
  endpoints: [{ kind: "internal", port: 80, protocol: "http", name: "http" }],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  id: appId,
  name: "us586-verify-lando",
  slug: "us586-verify-lando",
  root: AbsolutePath.make("/tmp/us586-verify-lando"),
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const missingPodmanApi = {
  info: Effect.void,
  ping: Effect.void,
  request: (request: EngineHttpRequest) =>
    Effect.succeed(
      request.method === "GET" && request.path.startsWith("/containers/json?")
        ? { status: 200, body: "[]" }
        : { status: 404, body: "" },
    ),
};

const withUserDataRoot = async <T>(run: (userDataRoot: string) => Promise<T>): Promise<T> => {
  const userDataRoot = await mkdtemp(join(tmpdir(), "lando-destroy-forgets-"));
  try {
    return await run(userDataRoot);
  } finally {
    await rm(userDataRoot, { recursive: true, force: true });
  }
};

const liveAppliedState = (userDataRoot: string) => {
  const paths = makeLandoPaths({ userDataRoot });
  const pluginStateDir = paths.pluginStateDir("@lando/provider-lando");
  return {
    pluginStateDir,
    stateDir: `${userDataRoot}/providers`,
    appliedPlanState: makePluginStateStore(
      makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
      AbsolutePath.make(pluginStateDir),
      ownerOnlyFileAccess,
    ),
  };
};

const listedAppIds = async (userDataRoot: string): Promise<string[]> => {
  const live = liveAppliedState(userDataRoot);
  const paths = makeLandoPaths({ userDataRoot });
  const config = Schema.decodeUnknownSync(GlobalConfig)({ userDataRoot });
  const appliedPlans = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedStateInventory: () => appliedPlans.listAppliedPlans(live.appliedPlanState, live.pluginStateDir),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "unobserved" },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]),
  });
  const result = await Effect.runPromise(
    listServices({ userDataRoot }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            ConfigService,
            ConfigService.of({
              load: Effect.succeed(config),
              get: (key) => Effect.succeed(config[key]),
            }),
          ),
          Layer.succeed(PathsService, paths),
          Layer.succeed(RuntimeProviderRegistry, registry),
        ),
      ),
    ),
  );
  return result.apps.map((entry) => entry.appId);
};

const makeProvider = async (userDataRoot: string, withApi: boolean) => {
  const live = liveAppliedState(userDataRoot);
  return Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        makeProviderLayer({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "linux",
          stateDir: live.stateDir,
          appliedPlanState: live.appliedPlanState,
          appliedPlanStateDir: live.pluginStateDir,
          ...(withApi ? { podmanApi: missingPodmanApi } : {}),
        }),
      ),
    ),
  );
};

const persistLivePlan = async (userDataRoot: string): Promise<void> => {
  const live = liveAppliedState(userDataRoot);
  await Effect.runPromise(persistAppliedPlan(live.appliedPlanState, plan));
};

describe("provider-lando destroy vs apps:list inventory", () => {
  test("destroy with removeState drops the applied plan that apps:list still listed for the destroyed app", async () => {
    await withUserDataRoot(async (userDataRoot) => {
      await persistLivePlan(userDataRoot);
      expect(await listedAppIds(userDataRoot)).toEqual([String(appId)]);

      const provider = await makeProvider(userDataRoot, true);
      await Effect.runPromise(
        provider.bringDown(
          { app: plan.id, plan },
          { containers: "remove", volumes: false, removeState: true },
        ),
      );

      expect(await listedAppIds(userDataRoot)).toEqual([]);
    });
  });

  test("failed destroy retains the apps:list plan until a fresh provider completes teardown", async () => {
    await withUserDataRoot(async (userDataRoot) => {
      await persistLivePlan(userDataRoot);
      expect(await listedAppIds(userDataRoot)).toEqual([String(appId)]);

      const unavailableProvider = await makeProvider(userDataRoot, false);
      const exit = await Effect.runPromiseExit(
        unavailableProvider.bringDown(
          { app: plan.id, plan },
          { containers: "remove", volumes: false, removeState: true },
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await listedAppIds(userDataRoot)).toEqual([String(appId)]);

      const recoveredProvider = await makeProvider(userDataRoot, true);
      await Effect.runPromise(
        recoveredProvider.bringDown(
          { app: plan.id },
          { containers: "remove", volumes: false, removeState: true },
        ),
      );
      expect(await listedAppIds(userDataRoot)).toEqual([]);
    });
  });

  test("stop-style destroy keeps the applied plan apps:list reads", async () => {
    await withUserDataRoot(async (userDataRoot) => {
      await persistLivePlan(userDataRoot);
      const provider = await makeProvider(userDataRoot, true);
      await Effect.runPromise(
        provider.bringDown(
          { app: plan.id, plan },
          { containers: "remove", volumes: false, removeState: false },
        ),
      );

      expect(await listedAppIds(userDataRoot)).toEqual([String(appId)]);
    });
  });
});
