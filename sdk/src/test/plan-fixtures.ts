import { DateTime, Result, Schema } from "effect";
import {
  AbsolutePath,
  AppId,
  AppPlan,
  type AppPlanBase,
  AppliedAppPlan,
  CurrentExecutableAppPlan,
  ProviderId,
  ServiceName,
  ServicePlan,
} from "../schema/index.ts";

const checkServicePlan = Schema.decodeUnknownResult(Schema.toType(ServicePlan));
const checkAppPlan = Schema.decodeUnknownResult(Schema.toType(AppPlan));
const checkAppliedAppPlan = Schema.decodeUnknownResult(Schema.toType(AppliedAppPlan));
const checkExecutableAppPlan = Schema.decodeUnknownResult(Schema.toType(CurrentExecutableAppPlan));

const validFixture = <A>(fixture: string, result: Result.Result<A, Schema.SchemaError>): A => {
  if (Result.isFailure(result)) throw new Error(`Invalid ${fixture} fixture: ${result.failure.message}`);
  return result.success;
};

const fixtureMetadata = () => ({
  resolvedAt: DateTime.makeUnsafe("2026-05-10T18:51:00Z"),
  source: "@lando/sdk/test",
  runtime: 4 as const,
});

/**
 * Overrides replace whole fields. Pass `primaryService: undefined` for a plan
 * with no elected primary service.
 */
export type AppPlanFixtureOverrides<Plan extends AppPlanBase = AppPlan> = Omit<
  Partial<Plan>,
  "primaryService"
> & {
  readonly primaryService?: ServiceName | undefined;
};

/**
 * Overrides replace whole fields.
 *
 * Not `Partial<ServicePlan>`: {@link ServicePlan} is a three-way union, and partialing
 * it distributes into per-member partials. Spreading a plan value while setting a field
 * only one member admits (such as `connection`) then fails to typecheck, so this maps
 * every field to the union of the members' types instead.
 */
export type ServicePlanFixtureOverrides = {
  readonly [Field in keyof ServicePlan]?: ServicePlan[Field];
};

/**
 * Create an inert service fixture. Overrides replace whole fields; no artifact,
 * command, mounts, or other realization intent is supplied by default.
 */
export const makeServicePlanFixture = (overrides: ServicePlanFixtureOverrides = {}): ServicePlan => {
  const processUser =
    overrides.processUser ??
    (overrides.user !== undefined && overrides.user.length > 0
      ? ({ source: "user", user: overrides.user } as const)
      : ({ source: "image" } as const));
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
    ...(overrides.processUser === undefined ? { processUser } : {}),
  };
  return validFixture("service plan", checkServicePlan(plan));
};

const appPlanFields = (fixture: string, overrides: AppPlanFixtureOverrides) => {
  const { primaryService, ...rest } = overrides;
  const provider = rest.provider ?? ProviderId.make("test");
  const web = ServiceName.make("web");
  const services = rest.services ?? { [web]: makeServicePlanFixture({ provider }) };
  for (const [key, service] of Object.entries(services))
    if (service.name !== key)
      throw new Error(`Invalid ${fixture} fixture: services key "${key}" holds service "${service.name}"`);
  const electsWeb = !Object.hasOwn(overrides, "primaryService") && Object.hasOwn(services, web);
  const primary = electsWeb ? web : primaryService;
  return {
    id: AppId.make("myapp"),
    name: "My App",
    slug: "myapp",
    root: AbsolutePath.make("/tmp/lando-sdk-fixture-myapp"),
    provider,
    routes: [],
    stores: [],
    fileSync: [],
    metadata: fixtureMetadata(),
    extensions: {},
    ...rest,
    services,
    ...(primary === undefined ? {} : { primaryService: primary }),
  };
};

/**
 * Create an inert synthetic app plan for pure tests. The default plan has one
 * `web` service, elected primary. A custom `services` map replaces it and keeps
 * `web` as primary only when the map has a `web` service. No execution marker is
 * supplied by default.
 */
export const makeAppPlanFixture = (overrides: AppPlanFixtureOverrides = {}): AppPlan =>
  validFixture("app plan", checkAppPlan({ events: {}, ...appPlanFields("app plan", overrides) }));

/**
 * Create a provider-recorded plan without invocation-time events.
 */
export const makeAppliedAppPlanFixture = (
  overrides: AppPlanFixtureOverrides<AppliedAppPlan> = {},
): AppliedAppPlan =>
  validFixture("applied app plan", checkAppliedAppPlan(appPlanFields("applied app plan", overrides)));

/**
 * Create a synthetic plan that is eligible for creation: the same defaults as
 * {@link makeAppPlanFixture} plus the current `valueModel` marker. It still
 * carries no image or command, so services that a provider will start need an
 * `artifact` and `command` override.
 */
export const makeExecutableAppPlanFixture = (
  overrides: AppPlanFixtureOverrides<CurrentExecutableAppPlan> = {},
): CurrentExecutableAppPlan =>
  validFixture(
    "executable app plan",
    checkExecutableAppPlan({ events: {}, ...appPlanFields("executable app plan", overrides), valueModel: 1 }),
  );
