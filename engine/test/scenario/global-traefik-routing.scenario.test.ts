import { describe, expect, test } from "bun:test";
import { containerHostConfigFragment } from "@lando/container-runtime/plan";

import { dockerCapabilitiesForPlatform } from "@lando/provider-docker";
import { providerLandoCapabilitiesForPlatform } from "@lando/provider-lando";
import { podmanCapabilitiesForPlatform } from "@lando/provider-podman";
import { globalServices } from "@lando/proxy-traefik";
import { GlobalServiceCapabilityError } from "@lando/sdk/errors";
import {
  type AppPlan,
  GlobalConfig,
  LandofileShape,
  PluginManifest,
  type ProviderCapabilities,
  ProviderId,
  ServiceConfig,
  ServiceName,
  landoSharedCrossAppNetworkName,
} from "@lando/sdk/schema";
import { AppPlanner, ConfigService } from "@lando/sdk/services";
import { Effect, Layer, Result, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import { validateGlobalServiceContributions } from "../../src/services/global-services.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { planLiteralTestLandofile, planTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer, testPaths } from "../paths-service.ts";

const traefikGlobalManifest = Schema.decodeSync(PluginManifest)({
  name: "@lando/proxy-traefik",
  version: "0.0.0",
  api: 4,
  description: "Routes user-app HTTP services through the global Traefik proxy.",
  contributes: {
    globalServices: [
      {
        id: "traefik",
        module: "./src/global-services/traefik.ts",
        enabledByDefault: true,
        requires: { providerCapabilities: ["sharedCrossAppNetwork"] },
        summary: "Global Traefik router",
      },
    ],
  },
});

const baseCapabilities = (overrides: Partial<ProviderCapabilities>): ProviderCapabilities => ({
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "lando",
  hostReachability: "emulated",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: false,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "portable",
  providerExtensions: [],
  ...overrides,
});

const sharedCrossAppNetworkName = () => landoSharedCrossAppNetworkName(testPaths().roots.userDataRoot);
const planApp = (
  landofileInput: Record<string, unknown>,
  capabilities: ProviderCapabilities,
): Promise<AppPlan> => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)(landofileInput);
  return Effect.runPromise(
    Effect.flatMap(AppPlanner, (planner) => planTestLandofile(planner, landofile, capabilities)).pipe(
      Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provideService(HostProviderOverride, ProviderId.make("lando")),
    ),
  );
};

const planUserApp = (capabilities: ProviderCapabilities): Promise<AppPlan> =>
  planApp({ name: "shop", services: { web: { image: "nginx:1.27", port: 80, home: false } } }, capabilities);

const canReachSharedAlias = (source: AppPlan, targets: ReadonlyArray<AppPlan>, alias: string): boolean => {
  const sourceNetwork = source.networking?.sharedNetworkMembership?.name;
  if (sourceNetwork === undefined) return false;

  return targets.some((target) => {
    const targetMembership = target.networking?.sharedNetworkMembership;
    if (targetMembership?.name !== sourceNetwork) return false;

    return Object.values(targetMembership.aliases).some((aliases) => aliases.includes(alias));
  });
};

describe("sharedCrossAppNetwork capability and provider-side wiring", () => {
  test("providers advertise sharedCrossAppNetwork on every supported platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(providerLandoCapabilitiesForPlatform(platform).sharedCrossAppNetwork).toBe(true);
      expect(dockerCapabilitiesForPlatform(platform).sharedCrossAppNetwork).toBe(true);
      expect(podmanCapabilitiesForPlatform(platform).sharedCrossAppNetwork).toBe(true);
    }
  });

  test("accepts the global Traefik contribution when the provider advertises sharedCrossAppNetwork", () => {
    const result = validateGlobalServiceContributions({
      manifests: [traefikGlobalManifest],
      providerCapabilities: baseCapabilities({ sharedCrossAppNetwork: true }),
      providerId: "docker",
    });

    expect(result.rejected).toHaveLength(0);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]?.contribution.id).toBe("traefik");
    expect(result.accepted[0]?.plugin).toBe("@lando/proxy-traefik");
  });

  test("rejects the global Traefik contribution with a GlobalServiceCapabilityError when sharedCrossAppNetwork is false", () => {
    const result = validateGlobalServiceContributions({
      manifests: [traefikGlobalManifest],
      providerCapabilities: baseCapabilities({ sharedCrossAppNetwork: false }),
      providerId: "stub-no-network",
    });

    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);

    const error = result.rejected[0];
    expect(error).toBeInstanceOf(GlobalServiceCapabilityError);
    if (error === undefined) throw new Error("expected at least one rejection");
    expect(error.id).toBe("traefik");
    expect(error.plugin).toBe("@lando/proxy-traefik");
    expect(error.providerId).toBe("stub-no-network");
    expect([...error.missing]).toEqual(["sharedCrossAppNetwork"]);
    expect(error.remediation).toContain("sharedCrossAppNetwork");
    expect(error.remediation).toContain("provider");
  });

  test("a per-app web service plan on a sharedCrossAppNetwork-capable provider exposes the route Traefik routes through", async () => {
    const plan = await planUserApp(baseCapabilities({ sharedCrossAppNetwork: true }));
    const web = plan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing from plan");

    expect(plan.routes.some((route) => route.hostname === "web.shop.lndo.site")).toBe(true);
    expect(plan.networking?.perAppBridge?.name).toBe("lando-shop");

    const validation = validateGlobalServiceContributions({
      manifests: [traefikGlobalManifest],
      providerCapabilities: baseCapabilities({ sharedCrossAppNetwork: true }),
      providerId: "docker",
    });
    expect(validation.accepted.map((entry) => entry.contribution.id)).toEqual(["traefik"]);
  });

  test("a contribution without provider-capability requirements is always accepted", () => {
    const manifest = Schema.decodeSync(PluginManifest)({
      name: "@lando/cert-mkcert",
      version: "0.0.0",
      api: 4,
      contributes: {
        globalServices: [
          {
            id: "mkcert-ca",
            module: "./src/global-services/mkcert.ts",
            enabledByDefault: true,
            summary: "Local CA install runner",
          },
        ],
      },
    });

    const result = validateGlobalServiceContributions({
      manifests: [manifest],
      providerCapabilities: baseCapabilities({ sharedCrossAppNetwork: false }),
      providerId: "lando",
    });

    expect(result.rejected).toHaveLength(0);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]?.contribution.id).toBe("mkcert-ca");
  });

  test("rejection enumerates every missing capability per contribution", () => {
    const manifest = Schema.decodeSync(PluginManifest)({
      name: "@lando/proxy-experimental",
      version: "0.0.0",
      api: 4,
      contributes: {
        globalServices: [
          {
            id: "experimental",
            module: "./src/global-services/experimental.ts",
            requires: {
              providerCapabilities: ["sharedCrossAppNetwork", "routeProvider"],
            },
            summary: "Hypothetical route-provider proxy",
          },
        ],
      },
    });

    const result = validateGlobalServiceContributions({
      manifests: [manifest],
      providerCapabilities: baseCapabilities({
        sharedCrossAppNetwork: false,
        routeProvider: false,
      }),
      providerId: "lando",
    });

    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);

    const error = result.rejected[0];
    if (error === undefined) throw new Error("expected at least one rejection");
    expect([...error.missing].sort()).toEqual(["routeProvider", "sharedCrossAppNetwork"]);
  });
});

describe("per-app NetworkingPlan + cross-app reachability", () => {
  test("emits a per-app bridge plus shared cross-app membership for a service app", async () => {
    const plan = await planUserApp(baseCapabilities({ sharedCrossAppNetwork: true }));
    expect(plan.networking?.perAppBridge?.name).toBe("lando-shop");
    expect(plan.networking?.sharedNetworkMembership?.name).toBe(sharedCrossAppNetworkName());
    expect(plan.networking?.sharedNetworkMembership?.aliases[ServiceName.make("web")]).toEqual([
      "web.shop.internal",
    ]);
  });

  test("rejects routed apps for a provider without sharedCrossAppNetwork", async () => {
    const result = planUserApp(baseCapabilities({ sharedCrossAppNetwork: false }));

    await expect(result).rejects.toHaveProperty("name", "CapabilityError");
    await expect(result).rejects.toHaveProperty(
      "message",
      "Routes require provider capability sharedCrossAppNetwork.",
    );
  });

  test("two apps and the global Traefik proxy all join the shared network and resolve each other", async () => {
    const capabilities = baseCapabilities({ sharedCrossAppNetwork: true });
    const [shop, blog, global] = await Promise.all([
      planApp(
        { name: "shop", services: { web: { image: "nginx:1.27", port: 80, home: false } } },
        capabilities,
      ),
      planApp(
        { name: "blog", services: { web: { image: "nginx:1.27", port: 80, home: false } } },
        capabilities,
      ),
      planApp(
        { name: "global", services: { traefik: { image: "nginx:1.27", port: 80, home: false } } },
        capabilities,
      ),
    ]);

    for (const plan of [shop, blog, global]) {
      expect(plan.networking?.sharedNetworkMembership?.name).toBe(sharedCrossAppNetworkName());
    }

    expect(shop.networking?.sharedNetworkMembership?.aliases[ServiceName.make("web")]).toEqual([
      "web.shop.internal",
    ]);
    expect(blog.networking?.sharedNetworkMembership?.aliases[ServiceName.make("web")]).toEqual([
      "web.blog.internal",
    ]);
    expect(global.networking?.sharedNetworkMembership?.aliases[ServiceName.make("traefik")]).toEqual([
      "traefik.global.internal",
    ]);

    const perAppBridges = [shop, blog, global].map((plan) => plan.networking?.perAppBridge?.name);
    expect(perAppBridges).toEqual(["lando-shop", "lando-blog", undefined]);
    expect(global.networking?.perAppBridge).toBeNull();

    const sharedNames = new Set(
      [shop, blog, global].map((plan) => plan.networking?.sharedNetworkMembership?.name),
    );
    expect(sharedNames).toEqual(new Set([sharedCrossAppNetworkName()]));

    expect(canReachSharedAlias(global, [shop, blog], "web.shop.internal")).toBe(true);
    expect(canReachSharedAlias(global, [shop, blog], "web.blog.internal")).toBe(true);
    expect(canReachSharedAlias(shop, [global], "traefik.global.internal")).toBe(true);
    expect(canReachSharedAlias(blog, [global], "traefik.global.internal")).toBe(true);
    expect(canReachSharedAlias(shop, [blog], "web.blog.internal")).toBe(true);
  });

  test("rejects Docker app routes when the host router uses Lando", async () => {
    const capabilities = dockerCapabilitiesForPlatform("linux");
    const dockerApp = planApp(
      { name: "shop", provider: "docker", services: { web: { image: "nginx:1.27", port: 80, home: false } } },
      capabilities,
    );
    await expect(dockerApp).rejects.toMatchObject({
      _tag: "RouteProviderMismatchError",
      providerId: "docker",
      hostProviderId: "lando",
    });
  });
});

test.each(["127.0.0.1", "192.0.2.24", "0.0.0.0", "::"])(
  "plans Traefik %s publication through the provider request",
  async (bindAddress) => {
    const contribution = globalServices.get("traefik");
    if (contribution === undefined) throw new Error("missing Traefik contribution");
    const config = Schema.decodeUnknownSync(GlobalConfig)({ router: { bindAddress } });
    const traefik = await Effect.runPromise(
      contribution.pipe(
        Effect.provideService(ConfigService, {
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
      ),
    );
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "global",
      services: {
        traefik: Schema.encodeUnknownSync(ServiceConfig)(traefik),
        "traefik-diagnostics": {
          type: "compose",
          image: "nginx:alpine",
          home: false,
          healthcheck: { kind: "command", command: ["true"] },
        },
      },
    });
    const plan = await Effect.runPromise(
      Effect.flatMap(AppPlanner, (planner) =>
        planLiteralTestLandofile(planner, landofile, providerLandoCapabilitiesForPlatform("linux")),
      ).pipe(
        Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(pathsServiceLayer()))),
        Effect.provide(PluginRegistryLayer.layer),
        Effect.provideService(HostProviderOverride, ProviderId.make("lando")),
      ),
    );
    const service = plan.services[ServiceName.make("traefik")];
    if (service === undefined) throw new Error("missing Traefik plan");
    expect(Result.getOrThrow(containerHostConfigFragment(plan, service))).toHaveProperty("PortBindings", {
      "80/tcp": [{ HostIp: bindAddress, HostPort: "38080" }],
      "443/tcp": [{ HostIp: bindAddress, HostPort: "38443" }],
    });
  },
);
