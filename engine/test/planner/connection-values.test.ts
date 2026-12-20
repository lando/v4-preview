import { expect, test } from "bun:test";
import { ServiceFeatureError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  type DatabaseConnection,
  PortNumber,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { validateConnectionValues } from "../../src/planner/connection-values.ts";
import { attachEffectiveTooling, effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import { servicePlanFromDraft, toAppFeatureDraft } from "../../src/planner/extensions.ts";
import { composeAppFeatures } from "../../src/services/app-feature.ts";
import { composeService } from "../../src/services/feature.ts";

const connection: DatabaseConnection = {
  family: "postgres",
  port: PortNumber.make(5544),
  creds: {
    user: "dbuser",
    database: "appdb",
    password: { _tag: "SecretRef", reference: "TOKEN" },
  },
};
const complete = (plan: Effect.Success<ReturnType<typeof composeService>>): ServicePlan =>
  ({
    ...plan,
    processUser:
      plan.user !== undefined && plan.user.length > 0
        ? { source: "user", user: plan.user }
        : { source: "image" },
  }) as ServicePlan;

const compose = () =>
  composeService({
    base: {
      name: ServiceName.make("db"),
      type: "postgres",
      provider: ProviderId.make("test"),
      primary: true,
      connection,
      defaultFeatures: [],
    },
    baseKind: "lando",
    appRoot: "/tmp/connection",
    appSlug: "connection",
    normalizedConfig: {},
    features: [
      {
        id: "db-env",
        definition: {
          id: "db-env",
          priority: 1,
          apply: (ctx) =>
            Effect.sync(() => {
              if (ctx.connection === undefined) throw new Error("missing connection");
              ctx.addEnv("POSTGRES_PASSWORD", ctx.connection.creds.password);
              ctx.addEnv("LANDO_DB_PASSWORD", ctx.connection.creds.password);
            }),
        },
      },
    ],
  }).pipe(Effect.map(complete));

test("carries typed connection through service and app feature views and finalization", async () => {
  // Given
  const service = await Effect.runPromise(compose());
  const draft = toAppFeatureDraft({
    name: "db",
    servicePlan: service,
    serviceResolution: { base: "lando", normalizedConfig: {}, features: [], connection },
    featureIds: [],
    primary: true,
  });
  if (draft instanceof ServiceFeatureError) throw draft;
  // When
  await Effect.runPromise(
    composeAppFeatures({
      appRoot: "/tmp/connection",
      services: [draft],
      features: [
        {
          id: "app",
          definition: {
            id: "app",
            priority: 1,
            apply: (ctx) =>
              Effect.sync(() =>
                ctx.forEachSelected((selected) => {
                  const value = selected.service.connection?.creds.password;
                  if (value === undefined) throw new Error("missing app view connection");
                  selected.addEnv("CLIENT", value);
                }),
              ),
          },
        },
      ],
    }),
  );
  const finalized = servicePlanFromDraft(draft, [], service.metadata, service.extensions);
  // Then
  expect(finalized.connection).toEqual(connection);
  expect(finalized.environment.CLIENT).toEqual(connection.creds.password);
});

test("rejects a feature overwrite that disagrees with canonical database facts without displaying values", async () => {
  // Given
  const service = await Effect.runPromise(compose());
  const changed: ServicePlan = makeServicePlanFixture({
    ...service,
    environment: { ...service.environment, POSTGRES_PASSWORD: "private-override" },
  });
  // When
  const error = await Effect.runPromise(
    validateConnectionValues("/tmp/connection", { db: changed }).pipe(Effect.flip),
  );
  // Then
  expect(error._tag).toBe("LandofileValidationError");
  expect(error.issues[0]?.path).toEqual(["services", "db", "environment", "POSTGRES_PASSWORD"]);
  expect(JSON.stringify(error)).not.toContain("private-override");
});

test("retains generated bound client environments through plan serialization and spreads", async () => {
  // Given
  const service = await Effect.runPromise(compose());
  const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
    id: AppId.make("connection"),
    name: "connection",
    slug: "connection",
    root: AbsolutePath.make("/tmp/connection"),
    provider: service.provider,
    services: { [service.name]: service },
    metadata: service.metadata,
    primaryService: undefined,
  });
  const attached = attachEffectiveTooling(plan, {
    psql: { service: "db", cmd: "psql", env: { PGPASSWORD: connection.creds.password } },
  });
  // When
  const copied: CurrentExecutableAppPlan = { ...structuredClone(attached) };
  // Then
  expect(effectiveToolingForPlan(copied)?.psql?.env?.PGPASSWORD).toEqual(connection.creds.password);
});
