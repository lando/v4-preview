import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@lando/sdk/plugins";
import type { AppPlan, ProviderCapabilities } from "@lando/sdk/schema";
import { PluginManifest, ProviderId } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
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
import * as Registry from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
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
const harness = async (options: { readonly appFeature?: boolean } = {}) => {
  const root = await mkdtemp(join(tmpdir(), "lando-cached-admission-"));
  const modules = [...bundledPluginModules(), ...(options.appFeature === true ? [privilegedPlugin] : [])];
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
