import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AnyAppPlan,
  AppId,
  AppPlan,
  AppRef,
  AppliedAppPlan,
  CurrentExecutableAppPlan,
  DataStorePlan,
  PortablePath,
  ProviderId,
  ServiceName,
  ServicePlan,
  appIdentityKey,
  appliedPlanRecord,
  planDataId,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { DateTime, Result, Schema, SchemaIssue } from "effect";

const FIXED_RESOLVED_AT = DateTime.makeUnsafe("2026-05-10T18:51:00Z");

const planMetadataFixture = {
  resolvedAt: FIXED_RESOLVED_AT,
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const servicePlanFixture: typeof ServicePlan.Encoded = {
  name: "web",
  type: "node",
  provider: "lando",
  environment: { NODE_ENV: "development" },
  processUser: { source: "image" },
  mounts: [
    {
      type: "bind",
      source: "/srv/apps/myapp",
      target: "/app",
      readOnly: false,
      realization: "passthrough",
    },
  ],
  endpoints: [
    {
      kind: "internal",
      port: 3000,
      protocol: "http",
      name: "web",
    },
  ],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: {
    resolvedAt: DateTime.formatIso(FIXED_RESOLVED_AT),
    source: planMetadataFixture.source,
    runtime: 4,
  },
  extensions: {},
};

test.each([
  { source: "project-user", user: "1000:1000" },
  { source: "user", user: "root" },
  { source: "image" },
] as const)("ServicePlan requires and round trips processUser %j", (processUser) => {
  const plan = { ...servicePlanFixture, processUser };
  expect(Schema.encodeSync(ServicePlan)(Schema.decodeUnknownSync(ServicePlan)(plan)).processUser).toEqual(
    processUser,
  );
  const { processUser: _processUser, ...withoutProcessUser } = plan;
  expect(Result.isFailure(Schema.decodeUnknownResult(ServicePlan)(withoutProcessUser))).toBe(true);
});

const appPlanFixture: typeof AppPlan.Encoded = {
  id: "myapp",
  name: "My App",
  slug: "myapp",
  root: "/srv/apps/myapp",
  provider: "lando",
  services: { web: servicePlanFixture },
  routes: [],
  stores: [],
  fileSync: [],
  events: {},
  metadata: {
    resolvedAt: DateTime.formatIso(FIXED_RESOLVED_AT),
    source: planMetadataFixture.source,
    runtime: 4,
  },
  extensions: {},
};

test.each(["A".repeat(64), "a".repeat(63), "g".repeat(64)])(
  "AppPlan rejects a malformed committed digest %s",
  (digest) => {
    const result = Schema.decodeUnknownResult(AppPlan)({
      ...appPlanFixture,
      committedLiteralDigests: [digest],
    });
    expect(Result.isFailure(result)).toBe(true);
  },
);

test("AppPlan preserves value-free committed digests through encoding", () => {
  const wire = { ...appPlanFixture, committedLiteralDigests: ["a".repeat(64)] };
  const decoded = Schema.decodeUnknownSync(AppPlan)(wire);
  expect(Schema.encodeSync(AppPlan)(decoded).committedLiteralDigests).toEqual(wire.committedLiteralDigests);
});

describe("AppRef", () => {
  test("decodes the three identity-namespace kinds (user | global | scratch)", () => {
    for (const kind of ["user", "global", "scratch"] as const) {
      const result = Schema.decodeUnknownResult(AppRef)({
        kind,
        id: kind === "global" ? "global" : "myapp",
        root: "/srv/apps/myapp",
      });
      expect(Result.isSuccess(result)).toBe(true);
    }
  });

  test("rejects an unknown kind discriminator with a structured ParseError", () => {
    const result = Schema.decodeUnknownResult(AppRef)({
      kind: "bogus",
      id: "myapp",
      root: "/srv/apps/myapp",
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some((issue) => (issue.path ?? []).includes("kind"))).toBe(true);
    }
  });

  test("rejects missing required fields with a structured ParseError", () => {
    const result = Schema.decodeUnknownResult(AppRef)({ kind: "user", id: "myapp" });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(issues.some((issue) => (issue.path ?? []).includes("root"))).toBe(true);
    }
  });
});

describe("ServicePlan", () => {
  test("preserves listener authority through service and executable app plan codecs", () => {
    // Given service-type advice in a current executable plan.
    const listenerAuthority = {
      owner: "launcher",
      daemon: "mongod",
      port: 27018,
      setting: "--port 27018",
    } as const;
    const service = Schema.decodeUnknownSync(ServicePlan)({ ...servicePlanFixture, listenerAuthority });
    const plan = Schema.decodeUnknownSync(CurrentExecutableAppPlan)({
      ...appPlanFixture,
      valueModel: 1,
      services: { web: Schema.encodeSync(ServicePlan)(service) },
    });

    // When both schemas encode and decode their wire representation.
    const serviceRoundTrip = Schema.decodeUnknownSync(ServicePlan)(Schema.encodeSync(ServicePlan)(service));
    const planRoundTrip = Schema.decodeUnknownSync(CurrentExecutableAppPlan)(
      Schema.encodeSync(AppPlan)(plan),
    );

    // Then the exact advice survives both boundaries.
    expect(serviceRoundTrip.listenerAuthority).toEqual(listenerAuthority);
    expect(planRoundTrip.services[ServiceName.make("web")]?.listenerAuthority).toEqual(listenerAuthority);
  });

  test.each(
    ["redis-password", { _tag: "SecretRef", reference: "REDIS_PASSWORD" }].flatMap((password) =>
      ["connection+credentials", "connection+sqlite", "credentials+sqlite"].map(
        (combination) => [combination, password] as const,
      ),
    ),
  )("rejects coexisting targets %s with password %j", (combination, password) => {
    // Given
    const creds = { user: "default", password, database: "0" };
    const service = {
      ...servicePlanFixture,
      ...(combination === "credentials+sqlite"
        ? {}
        : { connection: { family: "postgres", port: 5432, creds } }),
      ...(combination === "connection+sqlite" ? {} : { nonSqlCreds: creds }),
      ...(combination === "connection+credentials" ? {} : { sqlite: { path: "data/site.sqlite" } }),
    };
    // When
    const result = Schema.decodeUnknownResult(ServicePlan)(service);
    const appResult = Schema.decodeUnknownResult(AppPlan)({
      ...appPlanFixture,
      services: { web: service },
    });
    // Then
    expect(Result.isFailure(result)).toBe(true);
    expect(Result.isFailure(appResult)).toBe(true);
  });

  test("decodes a minimal MVP service (one mount, one endpoint) and preserves required fields", () => {
    const decoded = Schema.decodeUnknownSync(ServicePlan)(servicePlanFixture);
    expect(decoded.name).toBe(ServiceName.make("web"));
    expect(decoded.type).toBe("node");
    expect(decoded.provider).toBe(ProviderId.make("lando"));
    expect(decoded.environment).toEqual({ NODE_ENV: "development" });
    expect(decoded.mounts).toHaveLength(1);
    const mount = decoded.mounts[0];
    if (mount === undefined || mount.type !== "bind") throw new Error("expected bind mount");
    expect(mount.target).toBe(PortablePath.make("/app"));
    expect(mount.realization).toBe("passthrough");
    expect(decoded.endpoints).toHaveLength(1);
    const endpoint = decoded.endpoints[0];
    if (endpoint === undefined) throw new Error("endpoint missing");
    expect(endpoint.kind).toBe("internal");
    if (endpoint.kind !== "internal" || endpoint.protocol === "unix") {
      throw new Error("expected an internal TCP endpoint");
    }
    expect(endpoint.port).toBe(3000);
    expect(endpoint.protocol).toBe("http");
    expect(decoded.metadata.runtime).toBe(4);
  });

  test.each([
    "${secret:TOKEN}",
    { _tag: "SecretRef", reference: "TOKEN" },
    { _tag: "BoundText", parts: ["prefix", { reference: "TOKEN", encoding: "uri-component" }] },
  ] as const)("round-trips environment descriptors through JSON: %j", (value) => {
    // Given
    const authored = { ...servicePlanFixture, environment: { TOKEN: value } };
    // When
    const json = JSON.stringify(
      Schema.encodeSync(ServicePlan)(Schema.decodeUnknownSync(ServicePlan)(authored)),
    );
    const decoded = Schema.decodeUnknownSync(ServicePlan)(JSON.parse(json));
    // Then
    expect(decoded.environment).toEqual({ TOKEN: value });
  });

  test("rejects a malformed service (missing required `metadata`) with a structured ParseError", () => {
    const { metadata: _omitted, ...withoutMetadata } = servicePlanFixture;
    const result = Schema.decodeUnknownResult(ServicePlan)(withoutMetadata);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(issues.some((issue) => (issue.path ?? []).includes("metadata"))).toBe(true);
    }
  });

  test("rejects an unknown endpoint protocol literal", () => {
    const result = Schema.decodeUnknownResult(ServicePlan)({
      ...servicePlanFixture,
      endpoints: [{ kind: "internal", port: 3000, protocol: "websocket" }],
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
    }
  });
});

describe("AppPlan", () => {
  test("preserves current eligibility and typed event values through a strict JSON roundtrip", () => {
    // Given
    const input = {
      ...appPlanFixture,
      valueModel: 1,
      events: {
        "pre-start": [
          {
            step: { cmd: "echo ready", env: { TOKEN: { _tag: "SecretRef", reference: "TOKEN" } } },
            source: "host",
            sourceIndex: 3,
            status: "active",
          },
        ],
      },
    } as const;
    const strict = { onExcessProperty: "error" } as const;
    // When
    const plan = Schema.decodeUnknownSync(CurrentExecutableAppPlan)(input, strict);
    const decoded = Schema.decodeUnknownSync(CurrentExecutableAppPlan)(
      JSON.parse(JSON.stringify(Schema.encodeSync(CurrentExecutableAppPlan)(plan))),
      strict,
    );
    // Then
    expect(decoded.valueModel).toBe(1);
    expect(decoded.events).toEqual(input.events);
  });

  test("preserves missing legacy eligibility and requires an explicit current marker", () => {
    // Given
    const historical = appPlanFixture;
    // When
    const observed = Schema.decodeUnknownSync(AppPlan)(historical);
    const executable = Schema.decodeUnknownResult(CurrentExecutableAppPlan)(historical);
    // Then
    expect(Object.hasOwn(observed, "valueModel")).toBe(false);
    expect(Result.isFailure(executable)).toBe(true);
    expect(
      Schema.decodeUnknownSync(CurrentExecutableAppPlan)({ ...historical, valueModel: 1 }).valueModel,
    ).toBe(1);
  });

  test("refuses an environment name containing = for execution but keeps the applied record readable", () => {
    // Given a plugin-contributed name beside a dotted name whose value contains =
    const recorded = {
      ...appPlanFixture,
      valueModel: 1,
      services: {
        web: { ...servicePlanFixture, environment: { "EXAMPLE=": "value-canary", "app.mode-name": "a=b" } },
      },
    } as const;
    // When
    const { events: _events, ...appliedWire } = recorded;
    const applied = Schema.decodeUnknownResult(AppliedAppPlan)(appliedWire);
    const executable = Schema.decodeUnknownResult(CurrentExecutableAppPlan)(recorded, { errors: "all" });
    const assignable = Schema.decodeUnknownSync(CurrentExecutableAppPlan)({
      ...recorded,
      services: { web: { ...servicePlanFixture, environment: { "app.mode-name": "a=b" } } },
    });
    // Then
    expect(Result.isSuccess(applied)).toBe(true);
    if (Result.isSuccess(executable)) throw new Error("expected the executable decode to fail");
    expect(validationIssuesFromCause(executable.failure)).toEqual([
      expect.objectContaining({
        path: ["services", "web", "environment", "EXAMPLE="],
        reason: "environment.equals-in-name",
      }),
    ]);
    expect(JSON.stringify(validationIssuesFromCause(executable.failure))).not.toContain("value-canary");
    expect(assignable.services[ServiceName.make("web")]?.environment).toEqual({ "app.mode-name": "a=b" });
  });

  test("decodes data stores with default data kind and explicit cache keys", () => {
    const dataStore = Schema.decodeUnknownSync(DataStorePlan)({
      name: "myapp-db-data",
      scope: "app",
    });
    expect(dataStore.kind).toBe("data");

    const cacheStore = Schema.decodeUnknownSync(DataStorePlan)({
      name: "lando-cache-npm",
      scope: "global",
      kind: "cache",
      key: "npm",
    });
    expect(cacheStore).toMatchObject({ kind: "cache", key: "npm" });
  });

  test("decodes a minimal MVP app (one service, one mount, one endpoint)", () => {
    const decoded = Schema.decodeUnknownSync(AppPlan)(appPlanFixture);
    expect(decoded.id).toBe(AppId.make("myapp"));
    expect(decoded.name).toBe("My App");
    expect(decoded.slug).toBe("myapp");
    expect(decoded.root).toBe(AbsolutePath.make("/srv/apps/myapp"));
    expect(decoded.provider).toBe(ProviderId.make("lando"));
    expect(Object.keys(decoded.services)).toEqual(["web"]);
    const web = decoded.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing");
    expect(web.mounts).toHaveLength(1);
    expect(web.endpoints).toHaveLength(1);
    expect(decoded.routes).toEqual([]);
    expect(decoded.networking).toBeUndefined();
    expect(decoded.stores).toEqual([]);
    expect(decoded.metadata.runtime).toBe(4);
  });

  test("rejects a malformed plan (missing required `id`) with a structured ParseError", () => {
    const { id: _omitted, ...withoutId } = appPlanFixture;
    const result = Schema.decodeUnknownResult(AppPlan)(withoutId);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(issues.some((issue) => (issue.path ?? []).includes("id"))).toBe(true);
    }
  });

  test("rejects malformed nested service inside `services` record", () => {
    const result = Schema.decodeUnknownResult(AppPlan)({
      ...appPlanFixture,
      services: { web: { ...servicePlanFixture, provider: 123 } },
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(
        issues.some(
          (issue) => (issue.path ?? []).includes("services") && (issue.path ?? []).includes("provider"),
        ),
      ).toBe(true);
    }
  });
});

describe("planDataId", () => {
  const root = AbsolutePath.make("/srv/shop");
  const identity = { appRoot: root, ownerKey: appIdentityKey("owner", root) };
  test("a plan recorded without a data name owns its data under its own id", () => {
    expect(planDataId({ id: AppId.make("store"), root, identity })).toBe(AppId.make("store"));
    expect(planDataId({ id: AppId.make("store"), root })).toBe(AppId.make("store"));
  });
  test("a renamed plan owns its data under the slug of its data name", () => {
    expect(
      planDataId({ id: AppId.make("store"), root, identity: { ...identity, dataName: "My Shop" } }),
    ).toBe(AppId.make("my-shop"));
  });
});

describe("AnyAppPlan", () => {
  const desired = Schema.decodeUnknownSync(AppPlan)({
    ...appPlanFixture,
    events: {
      "pre-start": [{ step: "echo ready", source: "project", sourceIndex: 0, status: "active" }],
    },
  });

  test("keeps a desired plan's events through encoding", () => {
    // The desired member must win: the applied shape would accept the same value as excess
    // properties and silently drop the steps.
    const encoded = Schema.encodeSync(AnyAppPlan)(desired);
    expect(Object.hasOwn(encoded, "events")).toBe(true);
    expect(Schema.decodeUnknownSync(AnyAppPlan)(encoded)).toMatchObject({
      events: {
        "pre-start": [{ step: "echo ready", source: "project", sourceIndex: 0, status: "active" }],
      },
    });
  });

  test("round-trips an applied record without inventing events", () => {
    const record = appliedPlanRecord(desired);
    const encoded = Schema.encodeSync(AnyAppPlan)(record);
    expect(Object.hasOwn(encoded, "events")).toBe(false);
    expect(Object.hasOwn(Schema.decodeUnknownSync(AnyAppPlan)(encoded), "events")).toBe(false);
  });
});
