import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName, TunnelTarget } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Schema } from "effect";
import { defaultTunnelTarget } from "../../src/operations/share.ts";
import { web } from "./start-progress-topology-support.ts";

const service = ServiceName.make("web");
const routedPlan: AppPlan = makeAppPlanFixture({
  id: AppId.make("share-demo"),
  name: "share-demo",
  slug: "share-demo",
  root: AbsolutePath.make("/srv/apps/share-demo"),
  provider: ProviderId.make("lando"),
  services: {},
  routes: [
    {
      hostname: "share-demo.lndo.site",
      priority: 2,
      scheme: "https",
      service,
      backend: { service, protocol: "http", port: 8080 },
    },
  ],
});

describe("defaultTunnelTarget", () => {
  test.each([
    "*.app.lndo.site",
    "*-app.lndo.site",
    `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`,
  ])("produces a schema-valid tunnel target for route hostname %s", (hostname) => {
    const plan: AppPlan = makeAppPlanFixture({
      ...routedPlan,
      routes: routedPlan.routes.map((route) => ({ ...route, hostname })),
      primaryService: routedPlan.primaryService,
    });
    const target = Schema.decodeUnknownSync(TunnelTarget)(defaultTunnelTarget(plan));
    expect(target).toEqual({ _tag: "route", routeId: hostname, hostname });
  });

  test("shares the app itself when the plan disables the router", () => {
    // Given: a declared route that the disabled router never publishes.
    const plan: AppPlan = makeAppPlanFixture({
      ...routedPlan,
      router: { enabled: false },
      primaryService: routedPlan.primaryService,
    });
    // When
    const target = defaultTunnelTarget(plan);
    // Then
    expect(target).toEqual({ _tag: "route", routeId: plan.id });
  });

  for (const [condition, plan] of [
    ["the plan enables the router", { ...routedPlan, router: { enabled: true } }],
    ["a cached plan omits router", routedPlan],
  ] as const) {
    test(`shares the first route hostname when ${condition}`, () => {
      // When
      const target = defaultTunnelTarget(plan);
      // Then
      expect(target).toEqual({
        _tag: "route",
        routeId: "share-demo.lndo.site",
        hostname: "share-demo.lndo.site",
      });
    });
  }

  test("shares the app itself when no route exists", () => {
    // When
    const target = defaultTunnelTarget({ ...routedPlan, routes: [] });
    // Then
    expect(target).toEqual({ _tag: "route", routeId: routedPlan.id });
  });

  test("selects the elected service's primary listener route over other routes", () => {
    const worker = ServiceName.make("worker");
    const plan: AppPlan = makeAppPlanFixture({
      ...routedPlan,
      primaryService: worker,
      services: {
        [service]: web,
        [worker]: makeServicePlanFixture({
          ...web,
          name: worker,
          endpoints: [
            { kind: "internal", protocol: "http", port: 8080 },
            { kind: "internal", protocol: "http", port: 3000, primary: true },
          ],
        }),
      },
      routes: [
        ...routedPlan.routes,
        {
          hostname: "alternate.demo.test",
          scheme: "https",
          priority: 2,
          service: worker,
          backend: { service: worker, protocol: "http", port: 8080 },
        },
        {
          hostname: "primary.demo.test",
          scheme: "https",
          priority: 2,
          service: worker,
          backend: { service: worker, protocol: "http", port: 3000 },
        },
      ],
    });
    const target = defaultTunnelTarget(plan);
    expect(target).toEqual({ _tag: "route", routeId: "primary.demo.test", hostname: "primary.demo.test" });
  });
});

test("shares the generated HTTPS default route of a service whose primary listener is HTTP", () => {
  const plan: AppPlan = makeAppPlanFixture({
    ...routedPlan,
    primaryService: service,
    services: {
      [service]: makeServicePlanFixture({
        ...web,
        name: service,
        endpoints: [
          { kind: "internal", protocol: "http", port: 80, name: "web", primary: true },
          { kind: "internal", protocol: "https", port: 443, name: "web-https" },
        ],
        certs: { cn: "web.share-demo.internal", sans: ["web.share-demo.internal"], caId: "mkcert" },
      }),
    },
    routes: [
      {
        hostname: "share-demo.lndo.site",
        priority: 2,
        scheme: "https",
        service,
        backend: { service, protocol: "https", port: 443, host: "web.share-demo.internal" },
      },
    ],
  });
  expect(defaultTunnelTarget(plan)).toEqual({
    _tag: "route",
    routeId: "share-demo.lndo.site",
    hostname: "share-demo.lndo.site",
  });
});

test("selects the primary listener of a service that holds no generated certificate", () => {
  const plan: AppPlan = makeAppPlanFixture({
    ...routedPlan,
    primaryService: service,
    services: {
      [service]: makeServicePlanFixture({
        ...web,
        name: service,
        endpoints: [
          { kind: "internal", protocol: "http", port: 80, name: "web", primary: true },
          { kind: "internal", protocol: "https", port: 443, name: "web-https" },
        ],
      }),
    },
    routes: [
      {
        hostname: "primary.lndo.site",
        priority: 2,
        scheme: "https",
        service,
        backend: { service, protocol: "http", port: 80 },
      },
      {
        hostname: "tls.lndo.site",
        priority: 2,
        scheme: "https",
        service,
        backend: { service, protocol: "https", port: 443 },
      },
    ],
  });
  expect(defaultTunnelTarget(plan)).toEqual({
    _tag: "route",
    routeId: "primary.lndo.site",
    hostname: "primary.lndo.site",
  });
});
