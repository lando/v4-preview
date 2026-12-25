import { expect, test } from "bun:test";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { ConfigExpressionError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import {
  configExpressionIssuePath,
  materializeLandofileScopes,
  materializeServiceScopeSites,
  pathIsBlocked,
  serviceCredsScopeForPlan,
  serviceScopeContext,
} from "../../src/planner/landofile-scopes.ts";

test("keeps literal dots and numeric string keys in planner lint paths", () => {
  const error = new ConfigExpressionError({
    message: "Missing value.",
    expression: "{{ app.missing }}",
    filePath: "/app/.lando.yml",
    path: ["services", "web.v2", "environment", "0"],
    remediation: "Fix the expression.",
  });
  const path = configExpressionIssuePath(error);
  expect(path).toEqual(["services", "web.v2", "environment", "0"]);
  expect(pathIsBlocked([path], ["services", "web", "v2", "environment", "0"])).toBe(false);
  expect(pathIsBlocked([path], ["services", "web.v2", "environment", 0])).toBe(false);
});

test("advances recorded identity and connection sites without rescanning produced strings", async () => {
  const before = process.env.LANE_B_ENGINE_DATA;
  process.env.LANE_B_ENGINE_DATA = "{{ services.notAuthored.creds.password }}";
  try {
    const compiled = await Effect.runPromise(
      loadAuthoredDocuments(
        [
          {
            file: "/app/.lando.yml",
            value: {
              name: "demo",
              services: {
                web: {
                  environment: {
                    DATA: "{{ env.LANE_B_ENGINE_DATA }}",
                    DB_PORT: "{{ services.db.port }}",
                    URL: "pg://{{ url.encodeComponent(services.db.creds.password) }}:{{ services.db.port }}",
                  },
                },
              },
            },
          },
        ],
        { appRoot: "/app", file: "/app/.lando.yml" },
      ),
    );
    const identity = await Effect.runPromise(
      materializeLandofileScopes({
        landofile: compiled,
        appRoot: "/app",
        landofilePath: "/app/.lando.yml",
        globalConfig: undefined,
      }),
    );
    expect(identity.compiled.stage).toBe("identity-scoped");
    expect(identity.pendingSites).toHaveLength(2);
    const result = await Effect.runPromise(
      materializeServiceScopeSites({
        value: identity.landofile,
        pathPrefix: [],
        deferredSites: identity.pendingSites,
        landofilePath: "/app/.lando.yml",
        context: serviceScopeContext({
          ...identity,
          services: {
            db: {
              url: { _tag: "RouteText", parts: [{ service: "db", encoding: "raw" }] },
              hostname: {
                _tag: "RouteText",
                parts: [{ service: "db", member: "hostname", encoding: "raw" }],
              },
              origin: { _tag: "RouteText", parts: [{ service: "db", member: "origin", encoding: "raw" }] },
              publicPort: {
                _tag: "RouteText",
                parts: [{ service: "db", member: "publicPort", encoding: "raw" }],
              },
              scheme: { _tag: "RouteText", parts: [{ service: "db", member: "scheme", encoding: "raw" }] },
              creds: { user: "lando", database: "app", password: { _tag: "SecretRef", reference: "DB" } },
              port: 5544,
            },
          },
        }),
      }),
    );
    expect(result).toMatchObject({
      pendingSites: [],
      document: {
        services: {
          web: {
            environment: {
              DATA: "{{ services.notAuthored.creds.password }}",
              DB_PORT: "5544",
              URL: {
                _tag: "BoundText",
                parts: ["pg://", { reference: "DB", encoding: "uri-component" }, ":5544"],
              },
            },
          },
        },
      },
    });
  } finally {
    process.env.LANE_B_ENGINE_DATA = before;
  }
});

test("reconstructs trusted scope only from persisted connection facts including port", () => {
  const plan = makeAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/app"),
    provider: ProviderId.make("lando"),
    services: {
      [ServiceName.make("db")]: makeServicePlanFixture({
        name: ServiceName.make("db"),
        type: "postgres",
        provider: ProviderId.make("lando"),
        environment: { POSTGRES_PASSWORD: "must-not-be-used" },
        plannedPort: 5432,
        connection: {
          family: "postgres",
          port: 5544,
          creds: { user: "lando", database: "app", password: { _tag: "SecretRef", reference: "DB" } },
        },
      }),
    },
  });
  const scope = serviceCredsScopeForPlan(plan);
  expect(scope.db).toEqual({
    url: { _tag: "RouteText", parts: [{ service: "db", encoding: "raw" }] },
    hostname: { _tag: "RouteText", parts: [{ service: "db", member: "hostname", encoding: "raw" }] },
    origin: { _tag: "RouteText", parts: [{ service: "db", member: "origin", encoding: "raw" }] },
    publicPort: { _tag: "RouteText", parts: [{ service: "db", member: "publicPort", encoding: "raw" }] },
    scheme: { _tag: "RouteText", parts: [{ service: "db", member: "scheme", encoding: "raw" }] },
    creds: { user: "lando", database: "app", password: { _tag: "SecretRef", reference: "DB" } },
    port: 5544,
    connectionUrl: {
      _tag: "BoundText",
      parts: ["postgresql://lando:", { reference: "DB", encoding: "uri-component" }, "@db:5544/app"],
    },
  });
});

test("rehydrates the peer listen port recorded on the plan when it has no connection", () => {
  const plan = makeAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/app"),
    provider: ProviderId.make("lando"),
    services: {
      [ServiceName.make("edge")]: makeServicePlanFixture({
        name: ServiceName.make("edge"),
        type: "nginx",
        provider: ProviderId.make("lando"),
        plannedPort: 8080,
      }),
    },
  });
  expect(serviceCredsScopeForPlan(plan).edge).toEqual({
    url: { _tag: "RouteText", parts: [{ service: "edge", encoding: "raw" }] },
    hostname: { _tag: "RouteText", parts: [{ service: "edge", member: "hostname", encoding: "raw" }] },
    origin: { _tag: "RouteText", parts: [{ service: "edge", member: "origin", encoding: "raw" }] },
    publicPort: { _tag: "RouteText", parts: [{ service: "edge", member: "publicPort", encoding: "raw" }] },
    scheme: { _tag: "RouteText", parts: [{ service: "edge", member: "scheme", encoding: "raw" }] },
    port: 8080,
  });
});

test("locates canonical decode failures without rendering scope values into errors", async () => {
  const compiled = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file: "/app/.lando.local.yml",
          value: {
            name: "DO_NOT_RENDER_SCOPE_BYTES",
            services: { web: { environment: { BAD: "{{ app }}" } } },
          },
        },
      ],
      { appRoot: "/app", file: "/app/.lando.yml" },
    ),
  );
  const result = await Effect.runPromise(
    Effect.result(
      materializeLandofileScopes({
        landofile: compiled,
        appRoot: "/app",
        landofilePath: "/app/.lando.yml",
        globalConfig: undefined,
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure.path).toEqual(["services", "web", "environment", "BAD"]);
    expect(result.failure.filePath).toBe("/app/.lando.local.yml");
    expect(result.failure.expression).toBe("{{ app }}");
    expect(result.failure.remediation).toMatch(/\S/);
    expect(result.failure.message).not.toContain("DO_NOT_RENDER_SCOPE_BYTES");
  }
});

test("locates forbidden binding helpers at the canonical destination", async () => {
  const compiled = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file: "/app/.lando.yml",
          value: { services: { web: { environment: { BAD: "{{ lower(services.db.creds.password) }}" } } } },
        },
      ],
      { appRoot: "/app", file: "/app/.lando.yml" },
    ),
  );
  const identity = await Effect.runPromise(
    materializeLandofileScopes({
      landofile: compiled,
      appRoot: "/app",
      landofilePath: "/app/.lando.yml",
      globalConfig: undefined,
    }),
  );
  const result = await Effect.runPromise(
    Effect.result(
      materializeServiceScopeSites({
        value: identity.landofile.services?.[ServiceName.make("web")],
        pathPrefix: ["services", "web"],
        deferredSites: identity.pendingSites,
        landofilePath: "/app/.lando.yml",
        context: serviceScopeContext({
          ...identity,
          services: {
            db: {
              url: { _tag: "RouteText", parts: [{ service: "db", encoding: "raw" }] },
              hostname: {
                _tag: "RouteText",
                parts: [{ service: "db", member: "hostname", encoding: "raw" }],
              },
              origin: { _tag: "RouteText", parts: [{ service: "db", member: "origin", encoding: "raw" }] },
              publicPort: {
                _tag: "RouteText",
                parts: [{ service: "db", member: "publicPort", encoding: "raw" }],
              },
              scheme: { _tag: "RouteText", parts: [{ service: "db", member: "scheme", encoding: "raw" }] },
              creds: { user: "lando", database: "app", password: { _tag: "SecretRef", reference: "DB" } },
              port: 5432,
            },
          },
        }),
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result))
    expect(result.failure).toMatchObject({
      _tag: "ConfigExpressionError",
      path: ["services", "web", "environment", "BAD"],
      filePath: "/app/.lando.yml",
    });
});

test("service creds scope survives spreading the plan", () => {
  const plan = makeAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/app"),
    provider: ProviderId.make("lando"),
    services: {
      [ServiceName.make("db")]: makeServicePlanFixture({
        name: ServiceName.make("db"),
        type: "postgres",
        provider: ProviderId.make("lando"),
        plannedPort: 5432,
      }),
    },
  });
  // No identity-keyed side table: a spread copy derives the same scope.
  expect(serviceCredsScopeForPlan({ ...plan })).toEqual(serviceCredsScopeForPlan(plan));
});
