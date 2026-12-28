import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileValidationError, RouteInputError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";

import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const plan = (input: unknown) =>
  compileTestLandofile(input).pipe(
    Effect.flatMap((compiled) => planWithCapabilities(compiled, TestRuntimeProvider.capabilities)),
    Effect.provide(
      AppPlannerLayer.layer.pipe(
        Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, pathsServiceLayer())),
      ),
    ),
  );

for (const fixture of [
  { name: "absent", service: {}, expected: ["web.routes-app.lndo.site"] },
  { name: "empty service", service: { routes: [] }, expected: [] },
  { name: "authored service", service: { routes: ["service.test"] }, expected: ["service.test"] },
]) {
  test(`plans only the intended routes when declarations are ${fixture.name}`, async () => {
    // Given
    const input = {
      name: "routes-app",
      services: { web: { type: "nginx", ...fixture.service } },
    };
    // When
    const result = await Effect.runPromise(plan(input));
    // Then
    expect(result.routes.map(({ hostname }) => hostname)).toEqual(fixture.expected);
    expect(result.services[ServiceName.make("web")]?.routes).toHaveLength(fixture.expected.length);
  });
}

test("preserves distinct paths when routes share a host", async () => {
  // Given
  const input = {
    name: "route-identity",
    services: { web: { type: "nginx", routes: ["same.example.test/api", "same.example.test/admin"] } },
  };
  // When
  const result = await Effect.runPromise(plan(input));
  // Then
  expect(result.routes.map((route) => route.pathPrefix)).toEqual(["/api", "/admin"]);
  expect(result.services[ServiceName.make("web")]?.routes).toEqual([{ index: 0 }, { index: 1 }]);
});

test("plans shorthand routes with endpoint and pathPrefix", async () => {
  // Given
  const input = {
    name: "routes-app",
    services: { web: { type: "nginx", routes: ["web.example.test:80/api", "alias.example.test:80/other"] } },
  };
  // When
  const result = await Effect.runPromise(plan(input));
  // Then
  expect(result.routes).toMatchObject([
    {
      hostname: "web.example.test",
      scheme: "https",
      endpoint: 80,
      pathPrefix: "/api",
      backend: { port: 80 },
    },
    {
      hostname: "alias.example.test",
      scheme: "https",
      endpoint: 80,
      pathPrefix: "/other",
      backend: { port: 80 },
    },
  ]);
});

test("keeps separate HTTP and HTTPS backends on the same host and path", async () => {
  // Given
  const input = {
    name: "schemes",
    services: {
      web: { type: "nginx", routes: [{ hostname: "same.test", scheme: "http" }] },
      secure: { type: "nginx", routes: [{ hostname: "same.test", scheme: "https" }] },
    },
  };
  // When
  const result = await Effect.runPromise(plan(input));
  // Then
  expect(result.routes.map(({ scheme, backend }) => [scheme, String(backend.service)]).sort()).toEqual([
    ["http", "web"],
    ["https", "secure"],
  ]);
});

test("rejects conflicting declarations of one route with authored source keys", async () => {
  // Given
  const input = {
    name: "conflicts",
    services: {
      web: {
        type: "nginx",
        routes: ["same.test", { hostname: "same.test", filters: [{ kind: "addPrefix", prefix: "/new" }] }],
      },
    },
  };
  // When
  const result = await Effect.runPromise(Effect.result(plan(input)));
  // Then
  if (Result.isSuccess(result)) throw new Error("expected conflict");
  expect(result.failure).toBeInstanceOf(RouteInputError);
  expect(result.failure).toMatchObject({
    path: ["services", "web", "routes", 1],
    otherPath: ["services", "web", "routes", 0],
  });
  expect(result.failure.message).toContain("services.web.routes[0]");
  expect(result.failure).toHaveProperty("file");
});

test("dedupes equivalent declarations of one route without duplicate service refs", async () => {
  // Given
  const input = {
    name: "duplicates",
    services: { web: { type: "nginx", routes: ["same.test:80", { hostname: "same.test", filters: [] }] } },
  };
  // When
  const result = await Effect.runPromise(plan(input));
  // Then
  expect(result.routes).toHaveLength(1);
  expect(result.services[ServiceName.make("web")]?.routes).toEqual([{ index: 0 }]);
});

test("carries filters onto RoutePlan unchanged and omits the key when empty", async () => {
  // Given
  const wireFilters = [
    { kind: "stripPrefix", prefix: "/api" },
    { kind: "addPrefix", prefix: "/v1" },
  ] as const;
  const decodedFilters = [
    { kind: "stripPrefix", prefix: "/api" },
    { kind: "addPrefix", prefix: "/v1" },
  ] as const;
  const input = {
    name: "routes-app",
    services: {
      web: {
        type: "nginx",
        routes: [
          { hostname: "filtered.example.test", filters: wireFilters },
          { hostname: "plain.example.test", filters: [] },
        ],
      },
    },
  };
  // When
  const result = await Effect.runPromise(plan(input));
  // Then
  expect(result.routes[0]?.filters).toEqual(decodedFilters);
  expect(result.routes[1]).not.toHaveProperty("filters");
});

test("rejects invalid route shorthand with field issues before any provider action", async () => {
  // Given: only capabilities are supplied; no provider action service exists in the planner layer.
  const input = {
    name: "routes-app",
    services: { web: { type: "nginx", routes: ["ftp://bad.example.test"] } },
  };
  // When
  const result = await Effect.runPromise(Effect.result(plan(input)));
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) throw new Error("expected route rejection");
  expect(result.failure).toBeInstanceOf(LandofileValidationError);
  expect(result.failure).toMatchObject({ issues: [{ path: ["services", "web", "routes", 0] }] });
});

test.each([
  "{{ app.name }}.{{ router.defaultDomain }}",
  { hostname: "{{ app.name }}.{{ router.defaultDomain }}" },
])("plans slug-based hostname expressions once: %j", async (route) => {
  // Given
  const input = { name: "Routes Demo", services: { web: { type: "nginx", routes: [route] } } };
  // When
  const result = await Effect.runPromise(plan(input));
  // Then
  expect(result.routes.map(({ hostname }) => hostname)).toEqual(["routes-demo.lndo.site"]);
});

test("rejects a combined object hostname before provider action", async () => {
  // Given
  const input = {
    name: "routes-app",
    services: { web: { type: "nginx", routes: [{ hostname: "myapp.lndo.site:8080/api" }] } },
  };
  // When
  const result = await Effect.runPromise(Effect.result(plan(input)));
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(LandofileValidationError);
    expect(result.failure).toMatchObject({
      issues: [{ path: ["services", "web", "routes", 0, "hostname"] }],
    });
  }
});

test("rejects expression-produced template text instead of evaluating it again", async () => {
  // Given
  const input = {
    name: "Routes Demo",
    services: { web: { type: "nginx", routes: [{ hostname: "{{ join(['{{', ' app.name }}'], '') }}" }] } },
  };
  // When
  const result = await Effect.runPromise(Effect.result(plan(input)));
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(LandofileValidationError);
    expect(result.failure).toMatchObject({
      issues: [{ path: ["services", "web", "routes", 0, "hostname"] }],
    });
    if (!(result.failure instanceof LandofileValidationError)) throw result.failure;
    expect(result.failure.issues[0]?.message).toContain("{{ app.name }}");
  }
});

describe("a .lando.local.yml route list", () => {
  const planLayers = async (local: string) => {
    const root = await mkdtemp(join(tmpdir(), "lando-route-layers-"));
    try {
      const file = join(root, ".lando.yml");
      await writeFile(
        file,
        "name: layers\nservices:\n  web:\n    type: nginx\n    routes:\n      - app.test\n      - hostname: api.test\n        pathPrefix: /v1\n",
      );
      await writeFile(join(root, ".lando.local.yml"), local);
      const planned = await Effect.runPromise(
        loadLandofileLayers(root, file).pipe(
          Effect.flatMap((landofile) => planWithCapabilities(landofile, TestRuntimeProvider.capabilities)),
          Effect.provide(
            AppPlannerLayer.layer.pipe(
              Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, pathsServiceLayer())),
            ),
          ),
          Effect.provide(makeTestStateStore().layer),
        ),
      );
      return planned.routes.map(({ hostname, pathPrefix }) => `${hostname}${pathPrefix ?? ""}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  test("replaces every shared route with !override and nothing is left over", async () => {
    expect(await planLayers("services:\n  web:\n    routes: !override\n      - mine.test\n")).toEqual([
      "mine.test",
    ]);
  });

  test("removes every shared route with an empty !override", async () => {
    expect(await planLayers("services:\n  web:\n    routes: !override []\n")).toEqual([]);
  });

  test("changes the route it matches and adds the rest", async () => {
    expect(
      await planLayers(
        "services:\n  web:\n    routes:\n      - hostname: app.test\n        endpoint: 80\n      - mine.test\n",
      ),
    ).toEqual(["app.test", "api.test/v1", "mine.test"]);
  });

  test("refuses routes outside the service, which no service list could replace", async () => {
    await expect(
      planLayers("services:\n  web:\n    routes: !override []\nproxy:\n  web:\n    - leftover.test\n"),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ["proxy"], reason: "key.renamed" })],
    });
  });
});
