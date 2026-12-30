import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import type { AppPlan, ProviderCapabilities } from "@lando/sdk/schema";
import { PluginManifest, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { AppPlanner, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as AppPlanCache from "../../src/cache/app-plan.ts";
import * as AppCacheService from "../../src/cache/service.ts";
import { bundledPluginModules } from "../../src/composition.ts";
import { WORKTREE_ISOLATION_KEY } from "../../src/planner/worktree-isolation.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import {
  HOST_PROXY_PLAN_EXTENSION_KEY,
  hostProxyWorkspaceReason,
} from "../../src/subsystems/host-proxy/plan-extension.ts";
import {
  hostProxyEligibleServices,
  serviceHasHostProxyFeature,
} from "../../src/subsystems/host-proxy/worker-service-plan.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const providerId = ProviderId.make("test");
const WEB = ServiceName.make("web");

/** Provider capabilities that would allow host-proxy, so only the marker can disable it. */
const hostProxyCapabilities: ProviderCapabilities = {
  ...TestRuntimeProvider.capabilities,
  hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] },
};

const workspaceId = "ws_3f2a9c1e";
const isolation = (workspace?: string) => ({
  slug: "shop-workspace",
  hostnames: [],
  ports: [],
  ...(workspace === undefined ? {} : { workspace }),
});

const app = (marker?: Record<string, unknown>) => ({
  name: "shop-workspace",
  ...(marker === undefined ? {} : { [WORKTREE_ISOLATION_KEY]: marker }),
  services: { web: { image: "alpine", home: false } },
});

const explicitHostProxyType: ServiceType = {
  id: "explicit-host-proxy",
  name: "Explicit host proxy",
  base: "l337",
  schema: Schema.Unknown,
  resolve: (input) =>
    Effect.succeed({
      base: "l337" as const,
      normalizedConfig: input.service,
      features: [{ id: "lando.host-proxy" }],
    }),
};

const explicitHostProxyModule: LandoPluginModule = definePlugin({
  name: "@example/explicit-host-proxy",
  manifest: Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/explicit-host-proxy",
    version: "1.0.0",
    api: 4,
    entry: "index.js",
    contributes: { serviceTypes: [explicitHostProxyType.id] },
  }),
  serviceTypes: new Map([[explicitHostProxyType.id, explicitHostProxyType]]),
});

/** Plan with the app-plan cache live and every cache lookup recorded. */
const harness = async (extraModules: ReadonlyArray<LandoPluginModule> = []) => {
  const root = await mkdtemp(join(tmpdir(), "lando-workspace-host-proxy-"));
  const modules = [...bundledPluginModules(), ...extraModules];
  const planner = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(Registry.layerWith({ app: false, user: false }, modules), pathsServiceLayer()),
    ),
  );
  const entries: Array<AppPlan | null> = [];
  const original = AppPlanCache.readCachedAppPlan;
  const lookup = spyOn(AppPlanCache, "readCachedAppPlan").mockImplementation((input) =>
    original(input).pipe(
      Effect.tap((plan) => {
        entries.push(plan);
        return Effect.void;
      }),
    ),
  );
  const plan = (document: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const landofile = yield* compileTestLandofile(document, root);
        return yield* (yield* AppPlanner).plan(landofile, {
          capabilities: { placed: { provider: providerId, capabilities: hostProxyCapabilities } },
          purpose: "create",
        });
      }).pipe(
        Effect.provide(planner),
        Effect.provide(AppCacheService.layer),
        Effect.provideService(HostProviderOverride, providerId),
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            list: Effect.succeed([providerId]),
            select: () => Effect.succeed({ ...makeTestRuntimeProvider(), id: providerId }),
          }),
        ),
        Effect.result,
      ),
    ).then((result) => ({ cached: entries.at(-1) ?? null, result }));
  return {
    root,
    plan,
    cleanup: async () => {
      lookup.mockRestore();
      await rm(root, { recursive: true, force: true });
    },
  };
};

test("a workspace override plans no host-proxy service and explains the plan extension", async () => {
  const h = await harness();
  try {
    const { result } = await h.plan(app(isolation(workspaceId)));
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(hostProxyEligibleServices(result.success)).toEqual([]);
    const web = result.success.services[WEB];
    expect(web).toBeDefined();
    expect(web !== undefined && serviceHasHostProxyFeature(web)).toBe(false);
    expect(result.success.extensions[HOST_PROXY_PLAN_EXTENSION_KEY]).toEqual({
      runLando: { availability: "unavailable", reason: hostProxyWorkspaceReason },
    });
  } finally {
    await h.cleanup();
  }
});

test("a worktree override without a workspace id keeps host-proxy", async () => {
  const h = await harness();
  try {
    // worktree:create writes this marker without a workspace id.
    const { result } = await h.plan(app(isolation()));
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(hostProxyEligibleServices(result.success).map(({ name }) => name)).toEqual([WEB]);
    expect(result.success.extensions[HOST_PROXY_PLAN_EXTENSION_KEY]).toBeUndefined();
  } finally {
    await h.cleanup();
  }
});

test("a workspace app drops an explicitly requested host-proxy feature", async () => {
  const h = await harness([explicitHostProxyModule]);
  try {
    const document = (marker?: Record<string, unknown>) => ({
      name: "shop-workspace",
      ...(marker === undefined ? {} : { [WORKTREE_ISOLATION_KEY]: marker }),
      services: { web: { type: explicitHostProxyType.id, image: "alpine" } },
    });
    const plain = await h.plan(document());
    expect(plain.result._tag).toBe("Success");
    if (plain.result._tag !== "Success") return;
    expect(hostProxyEligibleServices(plain.result.success).map(({ name }) => name)).toEqual([WEB]);
    const { result } = await h.plan(document(isolation(workspaceId)));
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(hostProxyEligibleServices(result.success)).toEqual([]);
    expect(result.success.extensions[HOST_PROXY_PLAN_EXTENSION_KEY]).toEqual({
      runLando: { availability: "unavailable", reason: hostProxyWorkspaceReason },
    });
  } finally {
    await h.cleanup();
  }
});

test("a malformed workspace id is a planner issue", async () => {
  const h = await harness();
  try {
    const { result } = await h.plan(app(isolation("not a workspace id")));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileValidationError",
        issues: [
          {
            path: [WORKTREE_ISOLATION_KEY],
            message: "The worktree isolation marker is malformed.",
          },
        ],
      },
    });
  } finally {
    await h.cleanup();
  }
});

test("toggling the workspace id plans differently instead of serving the cached plan", async () => {
  const h = await harness();
  try {
    const withWorkspace = await h.plan(app(isolation(workspaceId)));
    expect(withWorkspace.result._tag).toBe("Success");
    const withoutWorkspace = await h.plan(app(isolation()));
    expect(withoutWorkspace.cached).toBeNull();
    expect(withoutWorkspace.result._tag).toBe("Success");
    if (withoutWorkspace.result._tag !== "Success") return;
    expect(hostProxyEligibleServices(withoutWorkspace.result.success).map(({ name }) => name)).toEqual([WEB]);
    const restored = await h.plan(app(isolation(workspaceId)));
    expect(restored.result._tag).toBe("Success");
    if (restored.result._tag !== "Success") return;
    expect(hostProxyEligibleServices(restored.result.success)).toEqual([]);
    expect(restored.result.success.extensions[HOST_PROXY_PLAN_EXTENSION_KEY]).toEqual({
      runLando: { availability: "unavailable", reason: hostProxyWorkspaceReason },
    });
  } finally {
    await h.cleanup();
  }
});
