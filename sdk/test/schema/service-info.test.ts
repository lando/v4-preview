import { expect, test } from "bun:test";
import {
  CertificatePlan,
  ServiceInfo,
  ServiceInfoConsistent,
  ServiceState,
  StartedService,
} from "@lando/sdk/schema";
import type { ServiceFeatureContext } from "@lando/sdk/services";
import { Schema } from "effect";

const service = {
  app: "demo",
  service: "db",
  api: 4,
  type: "postgres",
  provider: "test",
  primary: true,
  status: "running",
  connections: [
    {
      scope: "app",
      source: "listener",
      protocol: "tcp",
      host: "db",
      endpoint: { port: 15432, transport: "tcp", names: [], primary: true },
      binding: "assigned",
      port: 15432,
      url: "tcp://db:15432",
      alternateUrls: [],
      state: "active",
    },
  ],
  routes: [],
} as const;

test.each([
  "unknown",
  "stopped",
  "starting",
  "running",
  "healthy",
  "unhealthy",
  "ready",
  "completed",
  "restarting",
  "paused",
  "error",
])("shares state %s between info and startup", (state) => {
  expect(Schema.is(ServiceState)(state)).toBe(true);
  expect(Schema.decodeUnknownSync(ServiceInfo)({ ...service, status: state }).status).toBe(state);
  expect(
    Schema.decodeUnknownSync(StartedService)({ name: "db", state, connections: [], routes: [] }).state,
  ).toBe(state);
});

test("rejects unknown lifecycle strings instead of accepting arbitrary startup state", () => {
  expect(() =>
    Schema.decodeUnknownSync(StartedService)({ name: "db", state: "ready-ish", connections: [], routes: [] }),
  ).toThrow();
});

test.each(["built", "reused", "referenced"] as const)(
  "round trips a started service artifact outcome %s with and without a digest",
  (outcome) => {
    for (const artifact of [
      { ref: "node:22", outcome },
      { ref: "node:22", digest: "sha256:web", outcome },
    ] as const) {
      const input = { name: "web", state: "running", artifact, connections: [], routes: [] } as const;
      expect(Schema.encodeSync(StartedService)(Schema.decodeUnknownSync(StartedService)(input))).toEqual(
        input,
      );
    }
  },
);

test("rejects an unknown started service artifact outcome", () => {
  expect(() =>
    Schema.decodeUnknownSync(StartedService)({
      name: "web",
      state: "running",
      artifact: { ref: "node:22", outcome: "published" },
      connections: [],
      routes: [],
    }),
  ).toThrow();
});

test("preserves connections and routes when info crosses the SDK boundary", () => {
  // Given
  const input = {
    ...service,
    routes: [
      {
        protocol: "https",
        host: "*.app.lndo.site",
        endpoint: { port: 15432, transport: "tcp", names: [], primary: true },
        pathPrefix: "/api",
        hostMatch: "pattern",
        binding: "assigned",
        port: 8443,
        state: "active",
      },
    ],
  } satisfies typeof ServiceInfo.Encoded;
  // When
  const decoded = Schema.decodeUnknownSync(ServiceInfo)(input);
  const encoded = Schema.encodeSync(ServiceInfo)(decoded);
  // Then
  expect(encoded).toEqual(input);
});

test("preserves the historical certificate struct and typed generated consumer", () => {
  expect(Object.keys(CertificatePlan.fields)).toEqual(["cn", "sans", "caId"]);
  const mapped = CertificatePlan.mapFields((fields) => ({ ...fields }));
  expect(Object.keys(mapped.fields)).toEqual(["cn", "sans", "caId"]);
  const certificate: Parameters<ServiceFeatureContext["setCerts"]>[0] = CertificatePlan.make({
    cn: "web.internal",
    sans: ["web.internal"],
    caId: "test",
  });
  expect(certificate.cn).toBe("web.internal");
  const input = { cn: "web.internal", sans: ["web.internal"], caId: "test" };
  const HistoricalCertificatePlan = Schema.Struct({
    cn: Schema.String,
    sans: Schema.Array(Schema.String),
    caId: Schema.String,
  });
  const historical = Schema.decodeUnknownSync(HistoricalCertificatePlan)(input, {
    onExcessProperty: "error",
  });
  expect(Schema.encodeSync(CertificatePlan)(historical)).toEqual(input);
  const decoded = Schema.decodeUnknownSync(CertificatePlan)(input, { onExcessProperty: "error" });
  const encoded = Schema.encodeSync(CertificatePlan)(decoded);
  expect(encoded).toEqual(input);
  expect(Schema.decodeUnknownSync(HistoricalCertificatePlan)(encoded, { onExcessProperty: "error" })).toEqual(
    input,
  );
});

test.each([
  { state: "none" },
  { state: "custom" },
  { state: "none", cn: "web" },
  { state: "custom", sans: ["web"] },
  { state: "generated", cn: "web", sans: [], caId: "test" },
])("rejects marker-only, mixed, or fabricated certificate-plan forms %j", (input) => {
  expect(() => Schema.decodeUnknownSync(CertificatePlan)(input, { onExcessProperty: "error" })).toThrow();
});

test("round trips safe service metadata and JSON provider details", () => {
  const input = {
    ...service,
    artifact: { kind: "ref", ref: "node:22-alpine", digest: "sha256:example" },
    user: "node",
    workingDirectory: "/app",
    hostnames: ["web", "web.demo.internal"],
    certs: { state: "custom" },
    health: {
      check: {
        kind: "tcp",
        intervalSeconds: 10,
        timeoutSeconds: 2,
        retries: 3,
        target: "service",
        userSource: "service",
        user: "node",
        commandConfigured: false,
        configPath: ["services", "web", "healthcheck"],
      },
      state: "unhealthy",
    },
    providerInfo: { observation: "limited", retries: 2, labels: ["safe"] },
  } as const;
  expect(Schema.encodeSync(ServiceInfo)(Schema.decodeUnknownSync(ServiceInfo)(input))).toEqual(input);
});

test.each([
  ["running", "healthy", true],
  ["running", "starting", true],
  ["running", "unhealthy", true],
  ["healthy", "healthy", true],
  ["unhealthy", "unhealthy", true],
  ["stopped", "unknown", true],
  ["stopped", "not-monitored", true],
  ["stopped", "healthy", false],
  ["error", "unhealthy", false],
  ["paused", "starting", false],
  ["healthy", "unhealthy", false],
  ["healthy", "starting", false],
  ["unhealthy", "healthy", false],
  ["unhealthy", "starting", false],
  ["starting", "healthy", false],
  ["starting", "unhealthy", false],
  ["ready", "unhealthy", false],
  ["ready", "starting", false],
  ["ready", "healthy", true],
] as const)("status %s with health.state %s is consistent=%s", (status, healthState, consistent) => {
  const input = { ...service, status, health: { state: healthState } };
  expect(Schema.decodeUnknownResult(ServiceInfoConsistent)(input)._tag === "Success").toBe(consistent);
  if (consistent) {
    expect(ServiceInfoConsistent.make(input)).toEqual(input);
  } else {
    expect(() => ServiceInfoConsistent.make(input)).toThrow();
  }
});

test("the published ServiceInfo struct stays free of the cross-field check", () => {
  const input = { ...service, status: "stopped", health: { state: "healthy" } };
  expect(Schema.decodeUnknownResult(ServiceInfo)(input)._tag).toBe("Success");
  expect(Schema.decodeUnknownResult(ServiceInfoConsistent)(input)._tag).toBe("Failure");
});

test("rejects non-JSON provider details", () => {
  expect(() =>
    Schema.decodeUnknownSync(ServiceInfo)({ ...service, providerInfo: { invalid: () => 1 } }),
  ).toThrow();
});

test("round trips storage lifetime and the full resolved application mount", () => {
  const input = {
    ...service,
    mounts: [
      {
        type: "volume",
        target: "/data",
        source: "database",
        readOnly: false,
        origin: "planned",
        observation: "present",
        lifetime: "retained",
      },
      { type: "unknown", target: "/unknown", origin: "runtime", observation: "present", lifetime: "unknown" },
    ],
    appMount: {
      type: "bind",
      source: "/host/app",
      target: "/app",
      readOnly: false,
      realization: "accelerated",
      role: "app",
      mountKey: "app-mount",
      includes: [".git"],
      excludes: ["node_modules"],
    },
  } as const;
  const result = Schema.encodeSync(ServiceInfo)(Schema.decodeUnknownSync(ServiceInfo)(input));
  expect(result).toEqual(input);
});

test("preserves display credentials alongside scoped connections", () => {
  // Given
  const input = {
    ...service,
    creds: { user: "app", database: "app", password: "[REDACTED]", rootPassword: "[REDACTED]" },
  };
  // When
  const encoded = Schema.encodeSync(ServiceInfo)(Schema.decodeUnknownSync(ServiceInfo)(input));
  // Then
  expect(encoded).toEqual(input);
});

test.each(["password", "rootPassword"])("rejects deferred %s in the info display boundary", (field) => {
  // Given
  const input = {
    ...service,
    creds: {
      user: "app",
      database: "app",
      password: "[REDACTED]",
      [field]: { _tag: "SecretRef", reference: "DATABASE_PASSWORD" },
    },
  };
  // When / Then
  expect(() => Schema.decodeUnknownSync(ServiceInfo)(input)).toThrow();
});

test("rejects legacy structured host endpoints when decoding service info", () => {
  // Given
  const { connections: _, ...metadata } = service;
  const legacy = {
    ...metadata,
    endpoints: [{ kind: "internal", protocol: "tcp", port: 15432 }],
    internal: [],
  };
  // When / Then
  expect(() => Schema.decodeUnknownSync(ServiceInfo)(legacy)).toThrow();
});

test("rejects missing scoped connections when decoding service info", () => {
  // Given
  const { connections: _, ...incomplete } = service;
  // When / Then
  expect(() => Schema.decodeUnknownSync(ServiceInfo)(incomplete)).toThrow();
});

test.each([
  { name: "db", state: "running", routes: [], endpoints: [] },
  { name: "db", state: "running", routes: [], endpoints: [{ protocol: "tcp", port: 15432 }], internal: [] },
])("rejects invalid startup address contracts: %j", (input) => {
  // Given / When / Then
  expect(() => Schema.decodeUnknownSync(StartedService)(input)).toThrow();
});

test.each([
  { source: "project-user", user: "www-data" },
  { source: "user", user: "root" },
  { source: "image" },
] as const)("round trips the planned main process identity %j", (processUser) => {
  const input = { ...service, processUser };
  expect(Schema.encodeSync(ServiceInfo)(Schema.decodeUnknownSync(ServiceInfo)(input))).toEqual(input);
});

test.each([{ source: "project-user" }, { source: "user" }, { source: "unknown", user: "root" }])(
  "rejects incomplete or unknown main process identity %j",
  (processUser) => {
    expect(() => Schema.decodeUnknownSync(ServiceInfo)({ ...service, processUser })).toThrow();
  },
);

test("rejects a user on an image-default main process identity", () => {
  expect(() =>
    Schema.decodeUnknownSync(ServiceInfo)(
      { ...service, processUser: { source: "image", user: "root" } },
      { onExcessProperty: "error" },
    ),
  ).toThrow();
});
