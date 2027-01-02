import { describe, expect, test } from "bun:test";
import { resolveOpenTargets } from "@lando/engine/operations/open-targets";
import {
  type AppPlan,
  type EndpointPlan,
  ProviderId,
  ServiceName,
  type ServiceRoute,
  type StartedService,
} from "@lando/sdk/schema";
import { DateTime } from "effect";
import { isOpenableScheme } from "../../../src/cli/commands/open.ts";
import { routeRow } from "../connection-fixtures";

const plan: Pick<AppPlan, "services"> = {
  services: Object.fromEntries(
    ["api", "web"].map((name) => [
      name,
      {
        name: ServiceName.make(name),
        type: "generic",
        provider: ProviderId.make("test"),
        environment: {},
        processUser: { source: "image" as const },
        mounts: [],
        endpoints: [{ kind: "internal", protocol: "http", port: 80 }],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
        extensions: {},
      },
    ]),
  ),
};
const route = (host: string, protocol: "http" | "https" = "https") =>
  ({
    binding: "assigned",
    state: "active",
    host,
    hostMatch: "exact",
    protocol,
    port: protocol === "http" ? 8080 : 8443,
    url: `${protocol}://${host}:${protocol === "http" ? 8080 : 8443}/v1`,
    pathPrefix: "/v1",
    endpoint: { port: 80, transport: "tcp", names: [], primary: false },
  }) satisfies ServiceRoute;
const rows: readonly StartedService[] = [
  { name: "api", state: "running", connections: [], routes: [route("api.test", "http")] },
  {
    name: "web",
    state: "running",
    connections: [],
    routes: [route("web.test"), route("web-alt.test", "http")],
  },
];
const withWebEndpoints = (
  endpoints: readonly EndpointPlan[],
  options: { readonly generatedCertificate?: boolean } = {},
): Pick<AppPlan, "services"> => ({
  services: Object.fromEntries(
    Object.values(plan.services).map((service) => [
      service.name,
      service.name === "web"
        ? {
            ...service,
            endpoints,
            ...(options.generatedCertificate === true
              ? { certs: { cn: "web.test.internal", sans: ["web.test.internal"], caId: "mkcert" } }
              : {}),
          }
        : service,
    ]),
  ),
});

describe("resolveOpenTargets", () => {
  test.each([{}, { service: "web" }])(
    "selects a marked primary listener when secondary observations arrive first: %j",
    (selection) => {
      const declared = withWebEndpoints([
        { kind: "internal", protocol: "http", port: 8080 },
        { kind: "internal", protocol: "http", port: 80, primary: true },
      ]);
      const observed: readonly StartedService[] = [
        {
          name: "web",
          state: "running",
          connections: [],
          routes: [
            {
              ...route("secondary.test", "http"),
              endpoint: { port: 8080, transport: "tcp", names: [], primary: false },
            },
            route("primary.test", "http"),
          ],
        },
      ];
      expect(resolveOpenTargets(declared, selection, observed).map((target) => target.url)).toEqual([
        "http://primary.test:8080/v1",
      ]);
    },
  );

  test.each([{}, { service: "web" }])(
    "opens the HTTPS route a generated TLS listener serves beside the plain primary: %j",
    (selection) => {
      // A plain primary plus a non-primary HTTPS listener: each scheme's route binds its own listener.
      const declared = withWebEndpoints(
        [
          { kind: "internal", protocol: "http", port: 80, primary: true },
          { kind: "internal", protocol: "https", port: 443, name: "web-https" },
        ],
        { generatedCertificate: true },
      );
      const tls = { port: 443, transport: "tcp", names: ["web-https"], primary: false } as const;
      const both: readonly StartedService[] = [
        {
          name: "web",
          state: "running",
          connections: [],
          routes: [route("site.test", "http"), { ...route("site.test"), endpoint: tls }],
        },
      ];
      const httpsOnly: readonly StartedService[] = [
        {
          name: "web",
          state: "running",
          connections: [],
          routes: [{ ...route("site.test"), endpoint: tls }],
        },
      ];
      expect(resolveOpenTargets(declared, selection, both).map((target) => target.url)).toEqual([
        "https://site.test:8443/v1",
      ]);
      expect(resolveOpenTargets(declared, selection, httpsOnly).map((target) => target.url)).toEqual([
        "https://site.test:8443/v1",
      ]);
      // An HTTPS route an author bound to the plain primary is still that service's URL.
      const plainHttps: readonly StartedService[] = [
        { name: "web", state: "running", connections: [], routes: [route("site.test")] },
      ];
      expect(resolveOpenTargets(declared, selection, plainHttps).map((target) => target.url)).toEqual([
        "https://site.test:8443/v1",
      ]);
    },
  );

  test.each([{}, { service: "web" }])(
    "opens the primary-bound HTTPS route when no generated certificate lets the router verify the HTTPS listener: %j",
    (selection) => {
      // A plain primary plus an unmarked HTTPS listener with its own certificate.
      const declared = withWebEndpoints([
        { kind: "internal", protocol: "http", port: 80, primary: true },
        { kind: "internal", protocol: "https", port: 443, name: "web-https" },
      ]);
      const primary = { port: 80, transport: "tcp", names: ["web"], primary: true } as const;
      const tls = { port: 443, transport: "tcp", names: ["web-https"], primary: false } as const;
      const boundPrimary: readonly StartedService[] = [
        {
          name: "web",
          state: "running",
          connections: [],
          routes: [
            {
              ...route("site.test"),
              endpoint: primary,
              pathPrefix: "/primary",
              url: "https://site.test/primary",
            },
          ],
        },
      ];
      const observedTls: readonly StartedService[] = [
        {
          name: "web",
          state: "running",
          connections: [],
          routes: [
            { ...route("site.test"), endpoint: tls, pathPrefix: "/tls", url: "https://site.test/tls" },
          ],
        },
      ];
      // The primary is the only default listener, so the HTTPS route bound to it opens.
      expect(resolveOpenTargets(declared, selection, boundPrimary).map((target) => target.url)).toEqual([
        "https://site.test/primary",
      ]);
      // The unverifiable HTTPS listener is not a default target.
      expect(resolveOpenTargets(declared, selection, observedTls)).toEqual([]);
    },
  );

  test.each([{}, { service: "web" }])("leaves two unmarked HTTP listeners unresolved: %j", (selection) => {
    const declared = withWebEndpoints([
      { kind: "internal", protocol: "http", port: 80 },
      { kind: "internal", protocol: "http", port: 8080 },
    ]);
    const observed: readonly StartedService[] = [
      {
        name: "web",
        state: "running",
        connections: [],
        routes: [
          route("first.test", "http"),
          {
            ...route("second.test", "http"),
            endpoint: { port: 8080, transport: "tcp", names: [], primary: false },
          },
        ],
      },
    ];
    expect(resolveOpenTargets(declared, selection, observed)).toEqual([]);
    expect(resolveOpenTargets(declared, { all: true }, observed)).toHaveLength(2);
  });
  test.each([
    [{}, ["api.test"]],
    [{ service: "web" }, ["web.test"]],
    [{ all: true }, ["api.test", "web.test", "web-alt.test"]],
    [{ all: true, service: "web" }, ["web.test", "web-alt.test"]],
    [{ service: "missing" }, []],
  ] as const)("preserves selection %j", (selection, hosts) => {
    const result = resolveOpenTargets(plan, selection, rows);
    expect(result.map((target) => target.hostname)).toEqual([...hosts]);
  });

  test("preserves observed ports and route prefixes without guessing", () => {
    const result = resolveOpenTargets(plan, { service: "web" }, rows);
    expect(result.map((target) => target.url)).toEqual(["https://web.test:8443/v1"]);
  });

  test("prefers https within the first service", () => {
    const observed = [
      {
        name: "api",
        state: "running" as const,
        connections: [],
        routes: [route("plain.test", "http"), route("secure.test")],
      },
    ];
    expect(resolveOpenTargets(plan, {}, observed).map((target) => target.hostname)).toEqual(["secure.test"]);
  });

  test.each(["inactive", "unknown"] as const)("excludes %s assigned routes", (state) => {
    const observed = [
      { name: "web", state: "running" as const, connections: [], routes: [{ ...route("web.test"), state }] },
    ];
    expect(resolveOpenTargets(plan, { all: true }, observed)).toEqual([]);
  });

  test("excludes pending, wildcard, app-network and non-http connections", () => {
    const endpoint = { port: 80, transport: "tcp" as const, names: [], primary: false };
    const observed: readonly StartedService[] = [
      {
        name: "web",
        state: "running",
        routes: [
          {
            hostMatch: "exact",
            binding: "pending",
            state: "unknown",
            host: "pending.test",
            protocol: "https",
            pathPrefix: "/v1",
            endpoint,
          },
          routeRow({
            host: "*.wild.test",
            hostMatch: "pattern",
            protocol: "https",
            port: 8443,
            pathPrefix: "/v1",
          }),
        ],
        connections: [
          {
            scope: "app",
            source: "listener",
            binding: "assigned",
            state: "active",
            host: "web",
            protocol: "http",
            port: 80,
            url: "http://web",
            alternateUrls: [],
            endpoint,
          },
          {
            scope: "host",
            source: "publication",
            binding: "assigned",
            state: "active",
            host: "localhost",
            protocol: "tcp",
            port: 8080,
            url: "tcp://localhost:8080",
            alternateUrls: [],
            endpoint,
          },
        ],
      },
    ];
    expect(resolveOpenTargets(plan, { all: true }, observed)).toEqual([]);
  });

  test("uses active direct publications when routes are not active", () => {
    const observed: readonly StartedService[] = [
      {
        name: "web",
        state: "running",
        routes: [{ ...route("web.test"), state: "unknown" }],
        connections: [
          {
            scope: "host",
            source: "publication",
            binding: "assigned",
            state: "active",
            host: "localhost",
            protocol: "http",
            port: 49152,
            url: "http://localhost:49152",
            alternateUrls: [],
            endpoint: { port: 80, transport: "tcp", names: [], primary: false },
          },
        ],
      },
    ];
    expect(resolveOpenTargets(plan, {}, observed).map((target) => target.url)).toEqual([
      "http://localhost:49152",
    ]);
  });

  test("prefers observed routes before publications on earlier services", () => {
    const observed: readonly StartedService[] = [
      {
        name: "api",
        state: "running",
        routes: [],
        connections: [
          {
            scope: "host",
            source: "publication",
            binding: "assigned",
            state: "active",
            host: "localhost",
            protocol: "http",
            port: 8000,
            url: "http://localhost:8000",
            alternateUrls: [],
            endpoint: { port: 80, transport: "tcp", names: [], primary: false },
          },
        ],
      },
      ...rows.filter((row) => row.name === "web"),
    ];
    expect(resolveOpenTargets(plan, {}, observed).map((target) => target.hostname)).toEqual(["web.test"]);
  });

  test("collapses dual-scheme route observations without losing distinct prefixes", () => {
    const observed: readonly StartedService[] = [
      {
        name: "web",
        state: "running",
        connections: [],
        routes: [
          route("web.test", "http"),
          route("web.test"),
          { ...route("web.test"), pathPrefix: "/v2", url: "https://web.test:8443/v2" },
        ],
      },
    ];
    expect(resolveOpenTargets(plan, { all: true }, observed).map((target) => target.url)).toEqual([
      "https://web.test:8443/v1",
      "https://web.test:8443/v2",
    ]);
  });
});

test("only http and https schemes are openable", () => {
  expect(isOpenableScheme("https://a.test")).toBe(true);
  expect(isOpenableScheme("http://a.test")).toBe(true);
  expect(isOpenableScheme("ftp://a.test")).toBe(false);
  expect(isOpenableScheme("file:///etc/passwd")).toBe(false);
  expect(isOpenableScheme("invalid")).toBe(false);
});
