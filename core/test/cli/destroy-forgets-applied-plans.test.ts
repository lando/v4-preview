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
  type AppliedAppPlan,
  GlobalConfig,
  ProviderId,
  type ServicePlan,
} from "@lando/sdk/schema";
import { ConfigService, PathsService, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  makeAppliedAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Exit, Layer, Schema } from "effect";
import { listServices } from "../../src/cli/commands/list.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { podmanFixtureIdentity, podmanMarker, podmanMarkerPath } from "./destroy-snapshot-fixture.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("us586-verify-lando");

const web: ServicePlan = makeServicePlanFixture({
  type: "nginx",
  provider: providerId,
  artifact: { kind: "ref", ref: "nginx:alpine" },
  command: ["nginx"],
  endpoints: [{ kind: "internal", port: 80, protocol: "http", name: "http" }],
});

const plan: AppliedAppPlan = makeAppliedAppPlanFixture({
  id: appId,
  name: "us586-verify-lando",
  slug: "us586-verify-lando",
  root: AbsolutePath.make("/tmp/us586-verify-lando"),
  provider: providerId,
  services: { [web.name]: web },
  primaryService: undefined,
});

const missingPodmanApi = {
  info: Effect.void,
  ping: Effect.void,
  request: ({ method, path }: EngineHttpRequest) => {
    if (method === "GET" && path === podmanMarkerPath)
      return Effect.succeed({ status: 200, body: JSON.stringify(podmanMarker) });
    if (method === "GET" && path.startsWith("/containers/json?"))
      return Effect.succeed({ status: 200, body: "[]" });
    return Effect.succeed({ status: 404, body: "" });
  },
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
    socketPath: paths.providerSocketPath,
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
          ...(withApi ? { podmanApi: missingPodmanApi, socketPath: live.socketPath } : {}),
        }),
      ),
    ),
  );
};

const persistLivePlan = async (userDataRoot: string): Promise<void> => {
  const live = liveAppliedState(userDataRoot);
  const engineIdentity = podmanFixtureIdentity(live.socketPath);
  const applied: AppliedAppPlan = { ...plan, engineIdentity };
  await Effect.runPromise(persistAppliedPlan(live.appliedPlanState, applied));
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
