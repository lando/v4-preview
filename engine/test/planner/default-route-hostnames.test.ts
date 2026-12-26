import { describe, expect, test } from "bun:test";
import type { NormalizedRoute } from "@lando/landofile/route-normalize";
import { LandofileValidationError } from "@lando/sdk/errors";

import { AppId, ProviderId, ServiceName, ServicePlan } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect, Result, Schema } from "effect";

import { finalizeServices } from "../../src/planner/endpoints.ts";
import type { PlannedServiceDraft } from "../../src/planner/service-types.ts";

const APP_ROOT = "/tmp/myapp";
const APP_SLUG = "myapp";
const DEFAULT_DOMAIN = "lndo.site";
const PROVIDER = ProviderId.make("lando");
const HTTP_ENDPOINT = {
  kind: "internal" as const,
  protocol: "http" as const,
  port: 80,
  name: "http",
};

const phpishDraft = (routes: ReadonlyArray<NormalizedRoute> | undefined): PlannedServiceDraft => ({
  name: "appserver",
  hostnames: [],
  authoredArtifact: undefined,
  pullPolicy: undefined,
  authored: { byStore: new Map() },
  authoredStorage: undefined,
  homeIntent: { serviceType: "lando", home: false as const },
  draft: {
    name: ServiceName.make("appserver"),
    serviceName: "appserver",
    type: "php",
    artifact: { kind: "ref", ref: "php:8.4-cli" },
    serviceType: "php",
    provider: PROVIDER,
    primary: true,
    base: "lando",
    featureIds: [],
    normalizedConfig: {},
    environment: {},
    mounts: [],
    storage: [],
    buildSteps: [],
    endpoints: [HTTP_ENDPOINT],
    dependsOn: [],
    hostAliases: [],
  },
  logSources: [],
  routes,
  extensions: {},
});

const metadata: ServicePlan["metadata"] = {
  resolvedAt: DateTime.makeUnsafe("2026-08-25T00:00:00Z"),
  source: `${APP_ROOT}/.lando.yml`,
  runtime: 4,
};

describe("finalizeServices auto-generated hostnames", () => {
  test("attributes an overlong default hostname to its service before binding", async () => {
    const defaultDomain = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
    const result = await Effect.runPromise(
      finalizeServices({
        manifests: [],
        plannedServiceDrafts: [phpishDraft(undefined)],
        appId: AppId.make(APP_SLUG),
        appRoot: APP_ROOT,
        appSlug: APP_SLUG,
        appName: APP_SLUG,
        routerEnabled: true,
        defaultDomain,
        provider: PROVIDER,
        providerCapabilities: TestRuntimeProvider.capabilities,
        metadata,
        selectFileSyncEngine: Effect.succeed(undefined),
        ordinaryFileSyncReason: "native-provider",
        serviceNoProxy: [],
      }).pipe(Effect.result),
    );

    if (Result.isSuccess(result) || !(result.failure instanceof LandofileValidationError))
      throw new Error("Expected default hostname validation to fail");
    expect(result.failure.issues).toMatchObject([
      { rule: "landofile.route", path: ["services", "appserver"] },
    ]);
  });

  test.each(["docker", "lando"])("keeps %s HTTP endpoints internal", async (providerId) => {
    const provider = ProviderId.make(providerId);
    const draft = phpishDraft(undefined);
    const result = await Effect.runPromise(
      finalizeServices({
        manifests: [],
        plannedServiceDrafts: [{ ...draft, draft: { ...draft.draft, provider } }],
        appId: AppId.make(APP_SLUG),
        appRoot: APP_ROOT,
        appSlug: APP_SLUG,
        appName: APP_SLUG,
        routerEnabled: true,
        defaultDomain: DEFAULT_DOMAIN,
        provider,
        providerCapabilities: { ...TestRuntimeProvider.capabilities, sharedCrossAppNetwork: true },
        metadata,
        selectFileSyncEngine: Effect.succeed(undefined),
        ordinaryFileSyncReason: "native-provider",
        serviceNoProxy: [],
      }),
    );
    const service = Schema.decodeUnknownSync(ServicePlan)(result.services.appserver);
    expect(service.endpoints).toEqual([HTTP_ENDPOINT]);
  });
  test("routes to the marked HTTP primary after TCP using the configured default domain", async () => {
    // Given
    const draft = phpishDraft(undefined);
    const plannedServiceDraft: PlannedServiceDraft = {
      ...draft,
      draft: {
        ...draft.draft,
        endpoints: [
          { kind: "internal", protocol: "tcp", port: 1025, name: "smtp" },
          { kind: "internal", protocol: "http", port: 8080, name: "secondary" },
          { kind: "internal", protocol: "http", port: 8025, name: "ui", primary: true },
        ],
      },
    };

    // When
    const finalized = await Effect.runPromise(
      finalizeServices({
        manifests: [],
        plannedServiceDrafts: [plannedServiceDraft],
        appId: AppId.make(APP_SLUG),
        appRoot: APP_ROOT,
        appSlug: APP_SLUG,
        appName: APP_SLUG,
        routerEnabled: true,
        defaultDomain: "lando.test",
        provider: PROVIDER,
        providerCapabilities: TestRuntimeProvider.capabilities,
        metadata,
        selectFileSyncEngine: Effect.succeed(undefined),
        ordinaryFileSyncReason: "native-provider",
        serviceNoProxy: [],
      }),
    );

    // Then
    expect(finalized.routes).toHaveLength(1);
    expect(finalized.routes[0]).toMatchObject({
      hostname: `appserver.${APP_SLUG}.lando.test`,
      scheme: "https",
      endpoint: "ui",
      backend: { service: "appserver", protocol: "http", port: 8025 },
    });
  });

  test("still auto-generates service.slug.lndo.site without authored routes", async () => {
    // Given / When
    const finalized = await Effect.runPromise(
      finalizeServices({
        manifests: [],
        plannedServiceDrafts: [phpishDraft(undefined)],
        appId: AppId.make(APP_SLUG),
        appRoot: APP_ROOT,
        appSlug: APP_SLUG,
        appName: APP_SLUG,
        routerEnabled: true,
        defaultDomain: DEFAULT_DOMAIN,
        provider: PROVIDER,
        providerCapabilities: TestRuntimeProvider.capabilities,
        metadata,
        selectFileSyncEngine: Effect.succeed(undefined),
        ordinaryFileSyncReason: "native-provider",
        serviceNoProxy: [],
      }),
    );

    // Then
    expect(finalized.routes.map((route) => route.hostname)).toEqual([
      `appserver.${APP_SLUG}.${DEFAULT_DOMAIN}`,
    ]);
  });
});
