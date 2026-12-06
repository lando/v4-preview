import { DateTime, Schema } from "effect";
import { AbsolutePath, AppId, AppPlan, ProviderId, ServiceName, ServicePlan } from "../schema/index.ts";

const fixtureMetadata = () => ({
  resolvedAt: DateTime.makeUnsafe("2026-05-10T18:51:00Z"),
  source: "@lando/sdk/test",
  runtime: 4 as const,
});

/**
 * Create an inert service fixture. Overrides replace whole fields; no artifact,
 * command, mounts, or other realization intent is supplied by default.
 */
export const makeServicePlanFixture = (overrides: Partial<ServicePlan> = {}): ServicePlan => {
  const plan = {
    name: ServiceName.make("web"),
    type: "fixture",
    provider: ProviderId.make("test"),
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: fixtureMetadata(),
    extensions: {},
    ...overrides,
  };
  // In particular, the three mutually exclusive credential shapes are still
  // governed by the service schema, not a parallel fixture type.
  if (!Schema.is(ServicePlan)(plan)) throw new Error("Invalid service plan fixture");
  return plan;
};

/**
 * Create an inert synthetic app plan for pure tests. Overrides replace whole
 * fields. A custom services map replaces the default web service; the caller
 * may elect a different primary service explicitly. No execution marker is
 * supplied by default.
 */
export const makeAppPlanFixture = (overrides: Partial<AppPlan> = {}): AppPlan => {
  const provider = overrides.provider ?? ProviderId.make("test");
  const web = ServiceName.make("web");
  const services = overrides.services ?? { [web]: makeServicePlanFixture({ provider }) };
  const plan = {
    id: AppId.make("myapp"),
    name: "My App",
    slug: "myapp",
    root: AbsolutePath.make("/tmp/lando-sdk-fixture-myapp"),
    provider,
    services,
    ...(Object.hasOwn(services, web) ? { primaryService: web } : {}),
    routes: [],
    stores: [],
    fileSync: [],
    events: {},
    metadata: fixtureMetadata(),
    extensions: {},
    ...overrides,
  };
  if (!Schema.is(AppPlan)(plan)) throw new Error("Invalid app plan fixture");
  return plan;
};
