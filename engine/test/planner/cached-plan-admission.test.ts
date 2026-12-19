import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import type { AppPlan, ProviderCapabilities } from "@lando/sdk/schema";
import { LogSource, PluginManifest, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { AppFeatureDefinition, ServiceType } from "@lando/sdk/services";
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
import { LOG_SOURCES_EXTENSION_KEY } from "../../src/planner/extensions.ts";
import { fileSyncCacheInput } from "../../src/planner/file-sync-cache-input.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { HOST_PROXY_PLAN_EXTENSION_KEY } from "../../src/subsystems/host-proxy/plan-extension.ts";
import { HOST_IP_ENV_KEY } from "../../src/subsystems/networking.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const providerId = ProviderId.make("test");

const capabilities = (patch: Partial<ProviderCapabilities>): ProviderCapabilities => ({
  ...TestRuntimeProvider.capabilities,
  ...patch,
});

/** Authored-shaped services; `compileTestLandofile` owns the schema decode. */
type Services = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

const app = (root: string, services: Services) => ({
  name: "cached-admission",
  provider: providerId,
  runtime: 4,
  services,
});

const python = (patch: Readonly<Record<string, unknown>> = {}) => ({
  type: "python:3.12",
  home: false,
  ...patch,
});

/** An app feature nothing in the bundled set provides, so its requirement is the only refusal. */
const privilegedFeature: AppFeatureDefinition = {
  id: "test.needs-privileged",
  priority: 100,
  selectors: { names: ["web"] },
  requires: { providerCapabilities: ["privilegedServices"] },
  apply: () => Effect.void,
};

const privilegedPlugin = definePlugin({
  name: "@example/needs-privileged",
  manifest: Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/needs-privileged",
    version: "1.0.0",
    api: 4,
    entry: "index.js",
    contributes: { appFeatures: [privilegedFeature.id] },
  }),
  appFeatures: new Map([[privilegedFeature.id, privilegedFeature]]),
});

/**
 * Plan the app with the app-plan cache live and the cache lookup probed, so a test can prove the
 * second plan was served an entry rather than planned fresh.
 */
const harness = async (
  options: { readonly appFeature?: boolean; readonly modules?: ReadonlyArray<LandoPluginModule> } = {},
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-cached-admission-"));
  const modules = [
    ...bundledPluginModules(),
    ...(options.appFeature === true ? [privilegedPlugin] : []),
    ...(options.modules ?? []),
  ];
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
  const run = (services: Services, caps: ProviderCapabilities, purpose: "create" | "existing") =>
    Effect.runPromise(
      Effect.gen(function* () {
        const landofile = yield* compileTestLandofile(app(root, services), root);
        return yield* (yield* AppPlanner).plan(landofile, {
          capabilities: { placed: { provider: providerId, capabilities: caps } },
          purpose,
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
    plan: run,
    cleanup: () => {
      lookup.mockRestore();
      return rm(root, { recursive: true, force: true });
    },
  };
};

test("a bind-mount refusal withheld for creates never admits a create through the plan cache", async () => {
  // Given an existing-purpose plan cached while the provider withholds bind mounts, which is the
  // capability every app mount needs
  const h = await harness();
  try {
    const caps = capabilities({ bindMounts: false });
    const existing = await h.plan({ web: python() }, caps, "existing");
    expect(existing.result._tag).toBe("Success");
    // When a create-purpose plan reads that entry back
    const created = await h.plan({ web: python() }, caps, "create");
    // Then the cached plan is admitted for creation and refuses
    expect(created.cached).not.toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "bindMounts", providerId: "test" },
    });
  } finally {
    await h.cleanup();
  }
});

test("a published-port refusal withheld for creates never admits a create through the plan cache", async () => {
  // Given an existing-purpose plan cached while the provider cannot publish host ports
  const h = await harness();
  try {
    const caps = capabilities({ hostPortPublish: "none" });
    const services = { web: python({ ports: ["13188:3188"] }) };
    const existing = await h.plan(services, caps, "existing");
    expect(existing.result._tag).toBe("Success");
    // When a create-purpose plan reads that entry back
    const created = await h.plan(services, caps, "create");
    // Then publication is refused for the cached plan
    expect(created.cached).not.toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PublicationUnsupportedError", capability: "hostPortPublish", providerId: "test" },
    });
  } finally {
    await h.cleanup();
  }
});

test("a supervised stop signal refused for creates never admits a create through the plan cache", async () => {
  // Given an existing-purpose plan cached for a supervised service whose stop signal the helper
  // cannot deliver
  const h = await harness();
  try {
    const caps = capabilities({ composeSpec: "native", composeKnobs: { supported: ["stop_signal"] } });
    const services = { web: python({ command: "python -m http.server", stop_signal: "SIGCHLD" }) };
    const existing = await h.plan(services, caps, "existing");
    expect(existing.result._tag).toBe("Success");
    // When a create-purpose plan reads that entry back
    const created = await h.plan(services, caps, "create");
    // Then the cached plan is refused at the authored field
    expect(created.cached).not.toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileValidationError",
        issues: [expect.objectContaining({ path: ["services", "web", "stop_signal"] })],
      },
    });
  } finally {
    await h.cleanup();
  }
});

test("an image-pull refusal withheld for creates never admits a create through the plan cache", async () => {
  // Given an existing-purpose plan cached while the provider cannot pull images
  const h = await harness();
  try {
    const caps = capabilities({ artifactPull: false });
    const services = { web: python({ pull_policy: "always" }) };
    const existing = await h.plan(services, caps, "existing");
    expect(existing.result._tag).toBe("Success");
    // When a create-purpose plan reads that entry back
    const created = await h.plan(services, caps, "create");
    // Then the pull policy is refused for the cached plan
    expect(created.cached).not.toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "artifactPull", providerId: "test" },
    });
  } finally {
    await h.cleanup();
  }
});

test("a route-network refusal withheld for creates never admits a create through the plan cache", async () => {
  // Given an existing-purpose plan cached while the provider cannot share an app network
  const h = await harness();
  try {
    const caps = capabilities({ sharedCrossAppNetwork: false });
    const existing = await h.plan({ web: python() }, caps, "existing");
    expect(existing.result._tag).toBe("Success");
    // When a create-purpose plan reads that entry back
    const created = await h.plan({ web: python() }, caps, "create");
    // Then the route the default route assumes is refused for the cached plan
    expect(created.cached).not.toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "sharedCrossAppNetwork", providerId: "test" },
    });
  } finally {
    await h.cleanup();
  }
});

test("an app-feature requirement withheld for creates never admits a create through the plan cache", async () => {
  // Given an existing-purpose plan cached while the provider lacks the capability an activated
  // app feature requires
  const h = await harness({ appFeature: true });
  try {
    const caps = capabilities({ privilegedServices: false });
    const existing = await h.plan({ web: python() }, caps, "existing");
    expect(existing.result._tag).toBe("Success");
    // When a create-purpose plan reads that entry back
    const created = await h.plan({ web: python() }, caps, "create");
    // Then the cached plan names the feature that requires it
    expect(created.cached).not.toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "CapabilityError",
        capability: "privilegedServices",
        feature: "test.needs-privileged",
      },
    });
  } finally {
    await h.cleanup();
  }
});

test("a create plan cached before its provider withdrew a knob refuses the next create", async () => {
  // Given a create-purpose plan cached while the provider published host ports
  const h = await harness();
  try {
    const services = { web: python({ ports: ["13188:3188"] }) };
    const cached = await h.plan(services, capabilities({}), "create");
    expect(cached.result._tag).toBe("Success");
    // When the provider withdraws that capability without changing any cache-key fact
    const reread = await h.plan(services, capabilities({ hostPortPublish: "none" }), "create");
    // Then the entry is served and re-admitted against the reader's provider
    expect(reread.cached).not.toBeNull();
    expect(reread.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PublicationUnsupportedError", capability: "hostPortPublish" },
    });
  } finally {
    await h.cleanup();
  }
});

/** A service type contributing the follow log sources the test names, as a plugin does. */
const logSourceModule = (required: boolean): LandoPluginModule => {
  const id = required ? "required-follow-source" : "optional-follow-source";
  const serviceType: ServiceType = {
    id,
    name: id,
    base: "l337",
    schema: Schema.Unknown,
    resolve: (input) =>
      Effect.succeed({
        base: "l337" as const,
        normalizedConfig: input.service,
        features: [],
        logSources: [
          Schema.decodeUnknownSync(LogSource)({
            id: `${id}-file`,
            path: `/var/log/${id}.log`,
            stream: "stdout",
            strategy: "follow",
            required,
          }),
        ],
      }),
  };
  return definePlugin({
    name: `@example/${id}`,
    manifest: Schema.decodeUnknownSync(PluginManifest)({
      name: `@example/${id}`,
      version: "1.0.0",
      api: 4,
      entry: "index.js",
      contributes: { serviceTypes: [id] },
    }),
    serviceTypes: new Map([[id, serviceType]]),
  });
};

const logSourceApp = (required: boolean): Services => ({
  worker: {
    type: required ? "required-follow-source" : "optional-follow-source",
    image: "alpine:3.22",
    home: false,
  },
});

test("a capability change that alters a derived field misses the cache and refuses a required log source", async () => {
  // Given a plan cached while the provider follows log files, for a service whose source is required
  const h = await harness({ modules: [logSourceModule(true)] });
  try {
    const capable = capabilities({ serviceLogSources: true });
    const cached = await h.plan(logSourceApp(true), capable, "create");
    expect(cached.result._tag).toBe("Success");
    // When a provider that cannot follow log files plans for creation
    const created = await h.plan(logSourceApp(true), capabilities({ serviceLogSources: false }), "create");
    // Then the entry does not apply, and fresh planning refuses the required source
    expect(created.cached).toBeNull();
    expect(created.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "serviceLogSources" },
    });
  } finally {
    await h.cleanup();
  }
});

test("the same required log source is refused for existing containers too", async () => {
  // Given the same cached plan
  const h = await harness({ modules: [logSourceModule(true)] });
  try {
    await h.plan(logSourceApp(true), capabilities({ serviceLogSources: true }), "create");
    // When a provider that cannot follow log files plans for containers that already exist
    const existing = await h.plan(logSourceApp(true), capabilities({ serviceLogSources: false }), "existing");
    // Then the refusal stands, because a plan field depends on this capability
    expect(existing.cached).toBeNull();
    expect(existing.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CapabilityError", capability: "serviceLogSources" },
    });
  } finally {
    await h.cleanup();
  }
});

test("an unavailable follow source is re-derived rather than served stale from the cache", async () => {
  // Given a plan cached while the provider follows log files, for a service with an optional source
  const h = await harness({ modules: [logSourceModule(false)] });
  try {
    const capable = capabilities({ serviceLogSources: true });
    const first = await h.plan(logSourceApp(false), capable, "create");
    expect(first.result._tag).toBe("Success");
    const name = ServiceName.make("worker");
    if (first.result._tag === "Success")
      expect(first.result.success.services[name]?.extensions[LOG_SOURCES_EXTENSION_KEY]).toBeUndefined();
    // When a provider that cannot follow log files plans the same app
    const existing = await h.plan(
      logSourceApp(false),
      capabilities({ serviceLogSources: false }),
      "existing",
    );
    // Then the entry does not apply, and the fresh plan records the source as unavailable
    expect(existing.cached).toBeNull();
    expect(existing.result._tag).toBe("Success");
    if (existing.result._tag === "Success")
      expect(existing.result.success.services[name]?.extensions[LOG_SOURCES_EXTENSION_KEY]).toMatchObject({
        unavailableFollow: [{ id: "optional-follow-source-file" }],
      });
  } finally {
    await h.cleanup();
  }
});

test("host reachability is re-derived rather than served stale from the cache", async () => {
  // Given a plan cached while the provider could reach the host
  const h = await harness();
  try {
    const reachable = capabilities({ hostReachability: "emulated" });
    const first = await h.plan({ web: python() }, reachable, "create");
    expect(first.result._tag).toBe("Success");
    const name = ServiceName.make("web");
    if (first.result._tag === "Success")
      expect(first.result.success.services[name]?.environment[HOST_IP_ENV_KEY]).toBe("host.lando.internal");
    // When a provider that cannot reach the host plans the same app
    const existing = await h.plan({ web: python() }, capabilities({ hostReachability: "none" }), "existing");
    // Then the entry does not apply, and the fresh plan carries neither the variable nor the alias
    expect(existing.cached).toBeNull();
    if (existing.result._tag === "Success") {
      expect(existing.result.success.services[name]?.environment[HOST_IP_ENV_KEY]).toBeUndefined();
      expect(existing.result.success.services[name]?.hostAliases).toEqual([]);
    }
  } finally {
    await h.cleanup();
  }
});

test("shared cross-app networking is re-derived rather than served stale from the cache", async () => {
  // Given a plan cached while the provider advertised a shared cross-app network
  const h = await harness();
  try {
    const shared = capabilities({ sharedCrossAppNetwork: true });
    const first = await h.plan({ web: python() }, shared, "create");
    expect(first.result._tag).toBe("Success");
    if (first.result._tag === "Success")
      expect(first.result.success.networking?.sharedNetworkMembership).toBeDefined();
    // When a provider without that capability plans the same app
    const existing = await h.plan(
      { web: python() },
      capabilities({ sharedCrossAppNetwork: false }),
      "existing",
    );
    // Then the entry does not apply, and the fresh plan omits the membership
    expect(existing.cached).toBeNull();
    if (existing.result._tag === "Success")
      expect(existing.result.success.networking?.sharedNetworkMembership).toBeUndefined();
  } finally {
    await h.cleanup();
  }
});

test("the host-proxy extension is re-derived rather than served stale from the cache", async () => {
  // Given a plan cached while the provider declared a host-proxy container target
  const h = await harness();
  try {
    const proxied = capabilities({ hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] } });
    const first = await h.plan({ web: python() }, proxied, "create");
    expect(first.result._tag).toBe("Success");
    if (first.result._tag === "Success")
      expect(first.result.success.extensions[HOST_PROXY_PLAN_EXTENSION_KEY]).toBeUndefined();
    // When a provider that declares no target plans the same app
    const existing = await h.plan({ web: python() }, TestRuntimeProvider.capabilities, "existing");
    // Then the entry does not apply, and the fresh plan records host-proxy as unavailable
    expect(existing.cached).toBeNull();
    if (existing.result._tag === "Success")
      expect(existing.result.success.extensions[HOST_PROXY_PLAN_EXTENSION_KEY]).toMatchObject({
        runLando: { availability: "unavailable" },
      });
  } finally {
    await h.cleanup();
  }
});

const cacheKeyFor = (
  providerCapabilities: ProviderCapabilities,
  serviceInputs?: Readonly<Record<string, unknown>>,
) =>
  AppPlanCache.deriveAppPlanCacheKey({
    appRoot: "/app",
    hostProvider: "lando",
    landofile: { name: "app" },
    pluginManifests: [],
    providerCapabilities,
    ...(serviceInputs === undefined ? {} : { serviceInputs }),
  });

/** Facts whose read changes a plan field, so a different answer must miss the cache. */
const derivationFacts = [
  ["projectUserMapping", { projectUserMapping: "userns-keep-id" }],
  ["bindOwnership", { bindOwnership: "host-ids" }],
  ["composeSpec", { composeSpec: "none" }],
  ["serviceLogSources", { serviceLogSources: false }],
  ["hostReachability", { hostReachability: "none" }],
  ["sharedCrossAppNetwork", { sharedCrossAppNetwork: false }],
  ["hostProxy", { hostProxy: { containerTargets: [] } }],
  ["composeKnobs", { composeKnobs: { supported: ["restart"] } }],
] as const satisfies ReadonlyArray<readonly [string, Partial<ProviderCapabilities>]>;

/** Facts that only refuse a plan, which the admission re-runs for a cached plan too. */
const admissionOnlyFacts = [
  ["artifactBuild", { artifactBuild: !TestRuntimeProvider.capabilities.artifactBuild }],
  ["artifactPull", { artifactPull: !TestRuntimeProvider.capabilities.artifactPull }],
  ["hostPortPublish", { hostPortPublish: "none" }],
  ["ephemeralServiceRun", { ephemeralServiceRun: true }],
  ["serviceInit", { serviceInit: false }],
  ["parkedServices", { parkedServices: false }],
  ["providerExtensions", { providerExtensions: ["example"] }],
] as const satisfies ReadonlyArray<readonly [string, Partial<ProviderCapabilities>]>;

test.each(derivationFacts)("the cache key carries the %s derivation fact", (_fact, patch) => {
  // Given the same app under two providers that differ only in one derivation fact
  const base = cacheKeyFor(TestRuntimeProvider.capabilities);
  // When the key is derived for the other provider
  const changed = cacheKeyFor(capabilities(patch));
  // Then the entry cannot be served across the capability change
  expect(changed).not.toBe(base);
});

test.each(admissionOnlyFacts)("the cache key leaves the %s admission-only fact out", (_fact, patch) => {
  // Given the same app under two providers that differ only in one admission-only fact
  const base = cacheKeyFor(TestRuntimeProvider.capabilities);
  // When the key is derived for the other provider
  const changed = cacheKeyFor(capabilities(patch));
  // Then the cached plan is reused and admitted again by the planner
  expect(changed).toBe(base);
});

test("a Compose knob declaration's order is not cache-key material", () => {
  // Given two providers declaring the same knob support in different order
  const left = cacheKeyFor(capabilities({ composeKnobs: { supported: ["restart", "cap_add"] } }));
  const right = cacheKeyFor(capabilities({ composeKnobs: { supported: ["cap_add", "restart"] } }));
  expect(left).toBe(right);
});

test("the file-sync capability facts enter the key through the file-sync selection input", () => {
  // Given two providers differing only in whether they prepare file-sync volume targets
  const withoutTargets: ProviderCapabilities = { ...TestRuntimeProvider.capabilities };
  const withTargets = capabilities({ fileSyncTargets: "prepared-volume" });
  const keyFor = (caps: ProviderCapabilities) =>
    cacheKeyFor(caps, { fileSyncPolicy: fileSyncCacheInput({}, caps, []) });
  // When both derive a key with the planner's own file-sync projection
  expect(keyFor(withTargets)).not.toBe(keyFor(withoutTargets));
  // And a bind-mount performance change is key material the same way
  const slow = capabilities({ bindMountPerformance: "slow" });
  expect(keyFor(slow)).not.toBe(keyFor(TestRuntimeProvider.capabilities));
});
