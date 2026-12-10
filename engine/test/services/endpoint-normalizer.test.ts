import { expect, test } from "bun:test";
import { type EndpointPlan, ServiceConfig, groupLogicalEndpoints } from "@lando/sdk/schema";
import { Schema } from "effect";
import { endpointValidationError, normalizeEndpoints } from "../../src/services/endpoint-normalizer.ts";

test("classifies matching publications without promoting unknown TCP listeners", () => {
  // Given
  const contributions: readonly EndpointPlan[] = [
    { kind: "internal", port: 3000, protocol: "http", primary: true, name: "web" },
  ];
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    ports: ["13001:3001", { target: 3000, published: 13000, name: "browser", app_protocol: "opaque" }],
    expose: [3000, 9000],
  });
  // When
  const endpoints = normalizeEndpoints(contributions, config);
  // Then
  expect(endpoints).toEqual([
    ...contributions,
    { kind: "published", port: 3001, protocol: "tcp", publication: { hostPort: 13001 } },
    {
      kind: "published",
      port: 3000,
      protocol: "http",
      primary: true,
      name: "browser",
      appProtocol: "opaque",
      publication: { hostPort: 13000 },
    },
    { kind: "internal", port: 9000, protocol: "tcp" },
  ]);
  expect(groupLogicalEndpoints(endpoints).find((endpoint) => endpoint.port === 3000)?.names).toEqual([
    "browser",
    "web",
  ]);
});

test("preserves distinct bindings and aliases while deduplicating identical facets", () => {
  // Given
  const listener = { kind: "internal", port: 8080, protocol: "http", primary: true, name: "web" } as const;
  const config = Schema.decodeUnknownSync(ServiceConfig)({
    ports: ["18080:8080", "28080:8080", "18080:8080", "18080:8080/udp"],
  });
  // When
  const endpoints = normalizeEndpoints([listener, listener], config);
  // Then
  expect(endpoints).toEqual([
    listener,
    {
      kind: "published",
      port: 8080,
      protocol: "http",
      primary: true,
      name: "web",
      publication: { hostPort: 18080 },
    },
    {
      kind: "published",
      port: 8080,
      protocol: "http",
      primary: true,
      name: "web",
      publication: { hostPort: 28080 },
    },
    { kind: "published", port: 8080, protocol: "udp", publication: { hostPort: 18080 } },
  ]);
  expect(normalizeEndpoints([listener, listener], config)).toEqual(endpoints);
});

test.each([
  { wire: [], expected: [] },
  {
    wire: [{ kind: "internal", protocol: "tcp", port: 1234 }],
    expected: [{ kind: "internal", protocol: "tcp", port: 1234 }],
  },
])(
  "keeps explicit endpoints authoritative over contributions, ports and expose: $wire",
  ({ wire, expected }) => {
    // Given
    const config = Schema.decodeUnknownSync(ServiceConfig)({
      endpoints: wire,
      ports: ["18080:8080"],
      expose: [9000],
    });
    // When
    const normalized = normalizeEndpoints(
      [{ kind: "internal", protocol: "http", port: 8080, primary: true }],
      config,
    );
    // Then
    expect(normalized).toEqual([...expected]);
  },
);

test("publications inherit sparse scan defaults from every matching facet", () => {
  // Given
  const contributions: readonly EndpointPlan[] = [
    { kind: "internal", protocol: "http", port: 9000, scan: { path: "/minio/health/live" } },
    { kind: "published", protocol: "http", port: 9000, publication: {}, scan: { okCodes: [204] } },
    { kind: "internal", protocol: "http", port: 9001, scan: { path: "/" } },
  ];
  const config = Schema.decodeUnknownSync(ServiceConfig)({ ports: ["19000:9000", "19001:9001"] });
  // When
  const endpoints = normalizeEndpoints(contributions, config);
  // Then
  expect(endpoints.slice(3).map((endpoint) => endpoint.scan)).toEqual([
    { path: "/minio/health/live", okCodes: [204] },
    { path: "/" },
  ]);
});

test.each([
  { wire: [], expected: [] },
  {
    wire: [{ kind: "internal", protocol: "http", port: 9000 }],
    expected: [{ kind: "internal", protocol: "http", port: 9000 }],
  },
])("explicit endpoints replace discovery scan metadata: $wire", ({ wire, expected }) => {
  // Given
  const config = Schema.decodeUnknownSync(ServiceConfig)({ endpoints: wire, ports: ["19000:9000"] });
  // When
  const result = normalizeEndpoints(
    [{ kind: "internal", protocol: "http", port: 9000, scan: { path: "/health" } }],
    config,
  );
  // Then
  expect(result).toEqual([...expected]);
});

test.each([
  { first: { path: "/health" }, second: { path: "/" }, conflict: true },
  { first: { okCodes: [200, 204] }, second: { okCodes: [204] }, conflict: true },
  { first: { okCodes: [200, 204] }, second: { okCodes: [204, 200, 204] }, conflict: false },
  { first: { path: "/health" }, second: { okCodes: [] }, conflict: false },
])("preserves logical scan invariants before and after normalization: %j", ({ first, second, conflict }) => {
  // Given
  const contributions: readonly EndpointPlan[] = [
    { kind: "internal", protocol: "http", port: 9000, scan: first },
    { kind: "published", protocol: "http", port: 9000, publication: {}, scan: second },
  ];
  // When
  const normalized = normalizeEndpoints(
    contributions,
    Schema.decodeUnknownSync(ServiceConfig)({ ports: ["19000:9000"] }),
  );
  const errors = [contributions, normalized].map((endpoints) =>
    endpointValidationError(endpoints, { appRoot: "/app", serviceName: "storage" }),
  );
  // Then
  expect(errors.map((error) => error !== undefined)).toEqual([conflict, conflict]);
  if (conflict) {
    expect(errors.map((error) => error?.issues?.length)).toEqual([1, 1]);
    for (const error of errors) expect(error?.issues?.[0]?.message).toContain("9000/tcp");
  }
});

test("plans every explicit bind address in its canonical spelling without rewriting declarations", () => {
  // Given
  const feature: EndpointPlan = {
    kind: "published",
    port: 9000,
    protocol: "tcp",
    publication: { bindAddress: "FD00:0:0:0:0:0:0:A", hostPort: 19000 },
  };
  const ported = Schema.decodeUnknownSync(ServiceConfig)({
    ports: [
      { target: 8080, published: 18080, host_ip: "0:0:0:0:0:0:0:1" },
      { target: 8080, published: 18080, host_ip: "::1" },
    ],
  });
  const declared = Schema.decodeUnknownSync(ServiceConfig)({
    endpoints: [
      { kind: "published", port: 3000, protocol: "tcp", publication: { bindAddress: "FE80:0:0:0:0:0:0:1" } },
    ],
  });
  // When
  const fromPorts = normalizeEndpoints([feature], ported);
  const fromEndpoints = normalizeEndpoints([], declared);
  // Then
  expect(fromPorts).toEqual([
    {
      kind: "published",
      port: 9000,
      protocol: "tcp",
      publication: { bindAddress: "fd00::a", hostPort: 19000 },
    },
    { kind: "published", port: 8080, protocol: "tcp", publication: { bindAddress: "::1", hostPort: 18080 } },
  ]);
  expect(fromEndpoints).toEqual([
    { kind: "published", port: 3000, protocol: "tcp", publication: { bindAddress: "fe80::1" } },
  ]);
  expect(feature).toMatchObject({ publication: { bindAddress: "FD00:0:0:0:0:0:0:A" } });
  expect(ported.ports?.[0]?.hostIp).toBe("0:0:0:0:0:0:0:1");
  expect(declared.endpoints?.[0]).toMatchObject({ publication: { bindAddress: "FE80:0:0:0:0:0:0:1" } });
});
