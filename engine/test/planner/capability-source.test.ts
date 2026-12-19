import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type LandofileShape, type ProviderCapabilities, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  AppPlanner,
  type PlanCapabilitySource,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const hostProvider = ProviderId.make("host-engine");
const namedProvider = ProviderId.make("app-engine");

const pulls: ProviderCapabilities = { ...TestRuntimeProvider.capabilities, artifactPull: true };
const refusesPull: ProviderCapabilities = { ...TestRuntimeProvider.capabilities, artifactPull: false };

/** `pull_policy: always` plans only against a provider that pulls images. */
const document = (provider?: ProviderId): LandofileShape => ({
  name: "capability-source",
  runtime: 4,
  ...(provider === undefined ? {} : { provider }),
  services: {
    [ServiceName.make("web")]: {
      type: "compose",
      image: "alpine:3.22",
      pull_policy: "always",
      home: false,
    },
  },
});

interface Provider {
  /** Live capabilities, or unreachable. */
  readonly live: ProviderCapabilities | "unreachable";
  /** Offline declaration for this host, if the provider publishes one. */
  readonly declared?: ProviderCapabilities;
}

interface Scenario {
  readonly provider?: ProviderId;
  readonly source?: PlanCapabilitySource;
  readonly providers: Readonly<Partial<Record<ProviderId, Provider>>>;
}

const unavailable = (provider: ProviderId) =>
  new ProviderUnavailableError({
    providerId: provider,
    operation: "select",
    message: `${provider} is not running.`,
    remediation: `Start ${provider}.`,
  });

const plan = async (scenario: Scenario) => {
  const selected: ProviderId[] = [];
  const declarationsRead: ProviderId[] = [];
  const registry = makeTestRuntimeProviderRegistry({
    select: (target) => {
      const id = ProviderId.make(typeof target === "string" ? target : (target?.provider ?? "unnamed"));
      selected.push(id);
      const live = scenario.providers[id]?.live ?? "unreachable";
      return live === "unreachable"
        ? Effect.fail(unavailable(id))
        : Effect.succeed({ ...makeTestRuntimeProvider(), id, capabilities: live });
    },
  });
  const plugins = Layer.effect(
    PluginRegistry,
    PluginRegistry.useSync((bundled) =>
      PluginRegistry.of({
        ...bundled,
        declaredProviderCapabilities: (id) => {
          declarationsRead.push(id);
          return scenario.providers[id]?.declared;
        },
      }),
    ),
  ).pipe(Layer.provide(PluginRegistryLayer.layer));
  const result = await Effect.runPromise(
    AppPlanner.use((planner) =>
      planner.plan(literalTestLandofile(document(scenario.provider)), {
        purpose: "create",
        ...(scenario.source === undefined ? {} : { capabilities: scenario.source }),
      }),
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(
          Layer.provide(Layer.mergeAll(plugins, BunFileSystem.layer, pathsServiceLayer())),
        ),
      ),
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(HostProviderOverride, hostProvider),
      Effect.result,
    ),
  );
  return { result, selected, declarationsRead };
};

const failureOf = (result: Awaited<ReturnType<typeof plan>>["result"]) => {
  if (Result.isSuccess(result)) throw new Error("expected planning to fail");
  return result.failure;
};

describe("AppPlanner capability sources", () => {
  test("an app that names its provider plans with it and never asks the host provider", async () => {
    // Given app-engine pulls while the host provider is down
    // When
    const run = await plan({
      provider: namedProvider,
      providers: { [namedProvider]: { live: pulls, declared: refusesPull } },
    });
    // Then
    expect(Result.isSuccess(run.result)).toBe(true);
    expect(run.selected).toEqual([namedProvider]);
    expect(run.declarationsRead).not.toContain(hostProvider);
  });

  test("an app that names no provider plans with the host provider", async () => {
    // Given the host provider cannot pull and app-engine can
    // When
    const run = await plan({
      providers: { [hostProvider]: { live: refusesPull }, [namedProvider]: { live: pulls } },
    });
    // Then the host provider's refusal names the host provider
    expect(run.selected).toEqual([hostProvider]);
    expect(failureOf(run.result)).toMatchObject({
      _tag: "CapabilityError",
      capability: "artifactPull",
      providerId: hostProvider,
    });
  });

  describe("available (default)", () => {
    test.each([
      ["a named provider", namedProvider],
      ["the host provider", undefined],
    ] as const)("plans %s from its declaration while it is unreachable", async (_case, provider) => {
      // Given the plan's provider is down and declares that it pulls
      const id = provider ?? hostProvider;
      // When
      const run = await plan({
        ...(provider === undefined ? {} : { provider }),
        providers: { [id]: { live: "unreachable", declared: pulls } },
      });
      // Then: without the declaration this fails with the unavailability (below)
      expect(Result.isSuccess(run.result)).toBe(true);
      expect(run.selected).toEqual([id]);
    });

    test.each([
      ["refuses the capability", refusesPull],
      ["is missing", undefined],
    ] as const)("reports the unavailability when the declaration %s", async (_case, declared) => {
      // Given app-engine is down
      // When
      const run = await plan({
        provider: namedProvider,
        providers: {
          [namedProvider]:
            declared === undefined ? { live: "unreachable" } : { live: "unreachable", declared },
        },
      });
      // Then
      expect(failureOf(run.result)).toMatchObject({
        _tag: "ProviderUnavailableError",
        providerId: namedProvider,
      });
    });

    test("keeps a live refusal", async () => {
      // Given app-engine answers that it cannot pull, while declaring it can
      // When
      const run = await plan({
        provider: namedProvider,
        providers: { [namedProvider]: { live: refusesPull, declared: pulls } },
      });
      // Then
      expect(failureOf(run.result)).toMatchObject({ _tag: "CapabilityError", capability: "artifactPull" });
      expect(run.declarationsRead).not.toContain(namedProvider);
    });
  });

  test("live never falls back to a declaration", async () => {
    // Given app-engine is down and declares that it pulls
    // When
    const run = await plan({
      provider: namedProvider,
      source: "live",
      providers: { [namedProvider]: { live: "unreachable", declared: pulls } },
    });
    // Then
    expect(failureOf(run.result)).toMatchObject({
      _tag: "ProviderUnavailableError",
      providerId: namedProvider,
    });
    expect(run.declarationsRead).not.toContain(namedProvider);
  });

  describe("declared-first", () => {
    test("plans from the declaration without asking the provider", async () => {
      // Given app-engine is down and declares that it pulls
      // When
      const run = await plan({
        provider: namedProvider,
        source: "declared-first",
        providers: { [namedProvider]: { live: "unreachable", declared: pulls } },
      });
      // Then
      expect(Result.isSuccess(run.result)).toBe(true);
      expect(run.selected).toEqual([]);
    });

    test("asks the provider when its declaration refuses", async () => {
      // Given app-engine declares no pulls but pulls live
      // When
      const run = await plan({
        provider: namedProvider,
        source: "declared-first",
        providers: { [namedProvider]: { live: pulls, declared: refusesPull } },
      });
      // Then
      expect(Result.isSuccess(run.result)).toBe(true);
      expect(run.selected).toEqual([namedProvider]);
    });

    test("keeps the declared refusal when the provider is unreachable", async () => {
      // Given app-engine is down and declares no pulls
      // When
      const run = await plan({
        provider: namedProvider,
        source: "declared-first",
        providers: { [namedProvider]: { live: "unreachable", declared: refusesPull } },
      });
      // Then
      expect(failureOf(run.result)).toMatchObject({
        _tag: "CapabilityError",
        capability: "artifactPull",
        providerId: namedProvider,
      });
      expect(run.selected).toEqual([namedProvider]);
    });

    test("asks the provider when it publishes no declaration", async () => {
      // Given app-engine pulls live and declares nothing
      // When
      const run = await plan({
        provider: namedProvider,
        source: "declared-first",
        providers: { [namedProvider]: { live: pulls } },
      });
      // Then
      expect(Result.isSuccess(run.result)).toBe(true);
      expect(run.selected).toEqual([namedProvider]);
    });
  });

  describe("placed", () => {
    test("plans with the caller's capabilities without asking any provider", async () => {
      // Given the caller already holds app-engine's capabilities while app-engine is down
      // When
      const run = await plan({
        provider: namedProvider,
        source: { placed: { provider: namedProvider, capabilities: pulls } },
        providers: {},
      });
      // Then
      expect(Result.isSuccess(run.result)).toBe(true);
      expect(run.selected).toEqual([]);
    });

    test("refuses capabilities read from another provider than the plan's", async () => {
      // Given the Landofile names app-engine but the caller selected the host provider
      // When
      const run = await plan({
        provider: namedProvider,
        source: { placed: { provider: hostProvider, capabilities: pulls } },
        providers: {},
      });
      // Then
      expect(failureOf(run.result)).toMatchObject({ _tag: "ProviderConfigError", providerId: namedProvider });
    });
  });
});
