import { expect, test } from "bun:test";
import { type RoutePlan, ServiceName } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { routeFile } from "../src/proxy-paths.ts";
import { app } from "./proxy-tls-harness.ts";
import { makeAcceptanceFixture } from "./route-acceptance-fixture.ts";

const route = (hostname: string, scheme: RoutePlan["scheme"]): RoutePlan => ({
  hostname,
  priority: 2,
  scheme,
  service: ServiceName.make("web"),
  backend: { service: ServiceName.make("web"), protocol: "http", port: 8080 },
});

test.each([
  ["*.localhost", "https"],
  ["*.localhost", "both"],
  ["a.*.localhost", "https"],
  ["api-*.localhost", "both"],
] as const)("applyRoutes refuses %s over %s before mutating files", async (hostname, scheme) => {
  // Given: a configured router and no route file for the app.
  const fixture = makeAcceptanceFixture("linux");
  const before = new Map(fixture.files);

  // When: an HTTPS route no certificate can cover is applied.
  const result = await Effect.runPromise(
    fixture.service.applyRoutes([route(hostname, scheme)], app).pipe(Effect.result),
  );

  // Then: application fails with remediation and leaves files, CA calls, and writes untouched.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) throw new Error("Expected applyRoutes to reject an uncoverable HTTPS route");
  expect(result.failure).toMatchObject({
    _tag: "ProxyApplyError",
    cause: { classification: "uncoverable-https-route", hostnames: [hostname] },
  });
  expect(result.failure.message).toContain(hostname);
  expect(result.failure.remediation).toContain("scheme: http");
  expect(fixture.files).toEqual(before);
  expect(fixture.files.has(routeFile(fixture.dependencies.paths, app))).toBe(false);
  expect(fixture.calls).toEqual([]);
  expect(fixture.operations).toEqual([]);
});

test("applyRoutes still publishes an HTTP wildcard over a single-label domain", async () => {
  // Given: a configured router.
  const fixture = makeAcceptanceFixture("linux");
  const path = route("*.localhost", "http");

  // When: the HTTP-only wildcard is applied.
  const result = await Effect.runPromise(fixture.service.applyRoutes([path], app));

  // Then: it publishes without a certificate and without proving TLS.
  expect(result.appliedRoutes).toEqual([path]);
  expect(fixture.files.has(routeFile(fixture.dependencies.paths, app))).toBe(true);
  expect(fixture.calls).toEqual([]);
});
