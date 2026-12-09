import { describe, expect, test } from "bun:test";
import {
  BindAddress,
  EndpointInput,
  EndpointPlan,
  GeneratedCertificateEndpoint,
  PortNumber,
  RoutePlan,
  canonicalBindAddress,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decodeInput = Schema.decodeUnknownResult(EndpointInput, { onExcessProperty: "error" });
const decodePlan = Schema.decodeUnknownResult(EndpointPlan, { onExcessProperty: "error" });

describe("endpoint publication intent", () => {
  test("represents publish-with-defaults explicitly", () => {
    const result = decodeInput({
      kind: "published",
      protocol: "http",
      port: 8080,
      publication: {},
    });

    expect(Result.isSuccess(result)).toBe(true);
  });

  test.each(["tcp", "udp"] as const)("accepts published %s endpoints", (protocol) => {
    const result = decodePlan({
      kind: "published",
      protocol,
      port: 53,
      publication: { bindAddress: "127.0.0.1", hostPort: 5353 },
    });

    expect(Result.isSuccess(result)).toBe(true);
  });

  test("preserves optional application protocol metadata", () => {
    // Given / When
    const result = decodePlan({
      kind: "published",
      protocol: "tcp",
      port: 8080,
      appProtocol: "http/1.1",
      publication: {},
    });

    // Then
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.kind).toBe("published");
      if (result.success.kind === "published") expect(result.success.appProtocol).toBe("http/1.1");
    }
  });

  test("preserves application protocol metadata on internal endpoints", () => {
    // Given / When
    const result = Schema.decodeUnknownResult(EndpointInput)(
      { kind: "internal", protocol: "tcp", port: 8080, appProtocol: "http/1.1" },
      { onExcessProperty: "error" },
    );

    // Then
    expect(Result.isSuccess(result)).toBe(true);
  });

  test("accepts internal unix endpoints", () => {
    const result = decodeInput({
      kind: "internal",
      protocol: "unix",
      socketPath: "/run/app.sock",
    });

    expect(Result.isSuccess(result)).toBe(true);
  });

  test("rejects publication on unix endpoints", () => {
    const result = decodeInput({
      kind: "published",
      protocol: "unix",
      socketPath: "/run/app.sock",
      publication: {},
    });

    expect(Result.isFailure(result)).toBe(true);
  });

  test.each([
    "localhost",
    "999.1.1.1",
    "127.0.0.01",
    "127.0.0.1:8080",
    "",
    "::1]/a/[",
    "[::1]",
    "fe80::1%eth0",
    "::1 ",
    "1::2::3",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7",
    "1.2.3.4::",
    "::12345",
  ])("rejects invalid bind address %p", (bindAddress) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(BindAddress)(bindAddress))).toBe(true);
  });

  test.each([
    ["0.0.0.0", "0.0.0.0"],
    ["::", "::"],
    ["::1", "::1"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["0000:0000:0000:0000:0000:0000:0000:0001", "::1"],
    ["FE80::A", "fe80::a"],
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["1:2:3:4:5:6:7::", "1:2:3:4:5:6:7:0"],
    ["::ffff:127.0.0.1", "::ffff:7f00:1"],
    ["1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5:6:102:304"],
  ])("accepts whole address %p and keeps its spelling, canonically %p", (bindAddress, canonical) => {
    expect(Schema.decodeUnknownSync(BindAddress)(bindAddress)).toBe(bindAddress);
    expect(canonicalBindAddress(bindAddress)).toBe(canonical);
  });

  test.each([1, 65535])("accepts boundary port %i", (port) => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(PortNumber)(port))).toBe(true);
  });

  test.each([0, 65536, 1.5])("rejects invalid port %p", (port) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(PortNumber)(port))).toBe(true);
  });
});

test("route plans require a resolved HTTP backend", () => {
  const result = Schema.decodeUnknownResult(RoutePlan, { onExcessProperty: "error" })({
    hostname: "app.lndo.site",
    scheme: "https",
    service: "web",
    backend: { service: "web", protocol: "http", port: 8080 },
  });

  expect(Result.isSuccess(result)).toBe(true);
});

test("route plans accept an optional cross-engine backend host", () => {
  const result = Schema.decodeUnknownResult(RoutePlan, { onExcessProperty: "error" })({
    hostname: "web.shop.lndo.site",
    scheme: "https",
    service: "web",
    backend: { service: "web", protocol: "http", port: 32768, host: "host.lando.internal" },
  });

  expect(Result.isSuccess(result)).toBe(true);
  if (Result.isSuccess(result)) {
    expect(result.success.backend.host).toBe("host.lando.internal");
    expect(result.success.backend.port).toBe(32768);
  }
});

test("route plans carry plan-only verified backend TLS intent", () => {
  const result = Schema.decodeUnknownResult(RoutePlan, { onExcessProperty: "error" })({
    hostname: "app.lndo.site",
    scheme: "https",
    service: "web",
    backend: {
      service: "web",
      protocol: "https",
      port: 443,
      host: "web.app.internal",
      tls: { caId: "mkcert", serverName: "web.app.internal" },
    },
  });

  expect(Result.isSuccess(result)).toBe(true);
  if (Result.isSuccess(result))
    expect(result.success.backend.tls).toEqual({ caId: "mkcert", serverName: "web.app.internal" });
});

test("route backend TLS intent accepts no skip-verification or key material", () => {
  const result = Schema.decodeUnknownResult(RoutePlan, { onExcessProperty: "error" })({
    hostname: "app.lndo.site",
    scheme: "https",
    service: "web",
    backend: {
      service: "web",
      protocol: "https",
      port: 443,
      tls: { caId: "mkcert", serverName: "web.app.internal", insecureSkipVerify: true },
    },
  });

  expect(Result.isFailure(result)).toBe(true);
});

test("generated certificate endpoint declares only the owned HTTPS listener port", () => {
  const decoded = Schema.decodeUnknownSync(GeneratedCertificateEndpoint)({ port: 443 });
  expect(decoded.port).toBe(443);
  expect(
    Result.isFailure(
      Schema.decodeUnknownResult(GeneratedCertificateEndpoint, { onExcessProperty: "error" })({
        port: 443,
        caId: "mkcert",
      }),
    ),
  ).toBe(true);
});
