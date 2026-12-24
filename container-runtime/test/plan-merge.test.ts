import { expect, expectTypeOf, test } from "bun:test";
import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import {
  type AppPlan,
  type AppliedAppPlan,
  PortablePath,
  RoutePlan,
  ServiceName,
  appliedPlanRecord,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Schema } from "effect";
import { plan, service } from "./fixtures/environment-values.ts";

test("a partial apply keeps the old private network until its last container is replaced", () => {
  const worker = ServiceName.make("worker");
  const previous = {
    ...plan,
    services: { ...plan.services, worker: { ...service, name: worker } },
    networking: landoNetworkingPlan({
      slug: plan.slug,
      serviceNames: [service.name, worker],
      sharedCrossAppNetwork: true,
      authoredNetworks: [{ key: "old", external: false, members: { worker: [] } }],
    }),
  };
  const partial = mergeAppliedPlan(previous, plan);
  expect(partial.networking?.authoredNetworks?.map((n) => n.key)).toEqual(["old"]);
  expect(mergeAppliedPlan(partial, plan, { complete: true }).networking).toEqual(plan.networking);
});

test("projects hooks out of both complete and partial applied merges", () => {
  expectTypeOf<AppPlan>().not.toExtend<AppliedAppPlan>();
  const desired: AppPlan = makeAppPlanFixture({
    ...plan,
    events: { "pre-start": [{ step: "echo hook", source: "project", sourceIndex: 0, status: "active" }] },
    primaryService: plan.primaryService,
  });
  expect(mergeAppliedPlan(plan, desired)).not.toHaveProperty("events");
  expect(mergeAppliedPlan(plan, desired, { complete: true })).not.toHaveProperty("events");
});

test.each([
  { desired: "db", complete: false, expected: "db" },
  { desired: "web", complete: false, expected: "web" },
  { desired: "web", complete: true, expected: undefined },
  { desired: undefined, complete: false, expected: undefined },
])(
  "records desired primary $desired only if present (complete=$complete)",
  ({ desired, complete, expected }) => {
    const db = ServiceName.make("db");
    const previous = { ...plan, primaryService: service.name };
    const incoming = {
      ...plan,
      services: { [db]: { ...service, name: db } },
      ...(desired === undefined ? {} : { primaryService: ServiceName.make(desired) }),
    };

    const merged = mergeAppliedPlan(previous, incoming, { complete });

    if (expected === undefined) expect(merged).not.toHaveProperty("primaryService");
    else expect(merged).toHaveProperty("primaryService", expected);
  },
);

const route = Schema.decodeUnknownSync(RoutePlan)({
  hostname: "web.lndo.site",
  scheme: "http",
  service: "web",
  backend: { service: "web", protocol: "http", port: 80 },
});

test("remaps carried route refs by canonical equality and appends routes the incoming plan omits", () => {
  const other = { ...route, hostname: RoutePlan.fields.hostname.make("other.lndo.site") };
  const previous = {
    ...plan,
    routes: [route, other],
    services: { web: { ...service, routes: [{ index: 0 }, { index: 1 }] } },
  };
  const incoming = {
    ...plan,
    routes: [
      other,
      {
        backend: route.backend,
        service: route.service,
        scheme: route.scheme,
        hostname: route.hostname,
        priority: route.priority,
      },
    ],
    services: { db: { ...service, name: ServiceName.make("db"), routes: [{ index: 0 }] } },
  };

  expect(mergeAppliedPlan(previous, incoming).services[ServiceName.make("web")]?.routes).toEqual([
    { index: 1 },
    { index: 0 },
  ]);
  // The incoming plan does not name web's own route, so it is carried at the end
  // and the untouched container keeps a valid backend binding.
  const carriedOnly = mergeAppliedPlan(previous, { ...incoming, routes: [other] });
  expect(carriedOnly.services[ServiceName.make("web")]?.routes).toEqual([{ index: 1 }, { index: 0 }]);
  expect(carriedOnly.routes[1]).toEqual(route);
  expect(mergeAppliedPlan(previous, incoming).services[ServiceName.make("db")]).toBe(incoming.services.db);
});

test("carries only mounted previous stores while incoming store definitions win", () => {
  const retained = {
    ...service,
    mounts: ["data", "shared", "external"].map((store) => ({
      type: "volume" as const,
      store,
      target: PortablePath.make(`/${store}`),
      readOnly: false,
    })),
  };
  const previous = {
    ...plan,
    services: { web: retained },
    stores: ["data", "shared", "unused"].map((name) => ({
      name,
      scope: "app" as const,
      kind: "data" as const,
    })),
  };
  const incoming = {
    ...plan,
    services: { db: { ...service, name: ServiceName.make("db") } },
    stores: [{ name: "shared", scope: "global" as const, kind: "cache" as const }],
  };

  const merged = mergeAppliedPlan(previous, incoming);

  expect(merged.stores).toEqual([
    { name: "shared", scope: "global", kind: "cache" },
    { name: "data", scope: "app", kind: "data" },
  ]);
  expect<AppliedAppPlan>(mergeAppliedPlan(previous, incoming, { complete: true })).toEqual(
    appliedPlanRecord(incoming),
  );
  expect(mergeAppliedPlan(previous, incoming, { complete: false })).toEqual(merged);
});

test("keeps an untouched container's historical both route beside new per-scheme routes", () => {
  // Given: an applied record from before per-scheme plans, one route per service.
  const bothRoute = Schema.decodeUnknownSync(RoutePlan)({
    hostname: "db.lndo.site",
    scheme: "both",
    service: "db",
    backend: { service: "db", protocol: "http", port: 80 },
  });
  const previous = {
    ...plan,
    routes: [bothRoute],
    services: {
      web: { ...service, routes: [] },
      db: { ...service, name: ServiceName.make("db"), routes: [{ index: 0 }] },
    },
  };
  // When: a selected activation records fresh per-scheme routes for web only.
  const httpRoute = Schema.decodeUnknownSync(RoutePlan)({
    hostname: "web.lndo.site",
    scheme: "http",
    service: "web",
    backend: { service: "web", protocol: "http", port: 80 },
  });
  const httpsRoute = Schema.decodeUnknownSync(RoutePlan)({
    hostname: "web.lndo.site",
    scheme: "https",
    service: "web",
    backend: { service: "web", protocol: "https", port: 443 },
  });
  const incoming = {
    ...plan,
    routes: [httpRoute, httpsRoute],
    services: { web: { ...service, routes: [{ index: 0 }, { index: 1 }] } },
  };
  // Then: the untouched service keeps both its route object and its reference.
  const merged = mergeAppliedPlan(previous, incoming);
  expect(merged.services[ServiceName.make("db")]?.routes).toEqual([{ index: 2 }]);
  expect(merged.routes[2]).toEqual(bothRoute);
  expect(merged.services[ServiceName.make("web")]?.routes).toEqual([{ index: 0 }, { index: 1 }]);
});

test("selected apply keeps previous service order and appends new services (#3139)", () => {
  const app = ServiceName.make("app");
  const cache = ServiceName.make("cache");
  const previous = {
    ...plan,
    services: {
      web: { ...service, routes: [] },
      [app]: { ...service, name: app, routes: [] },
    },
  };
  const incoming = {
    ...plan,
    services: {
      web: { ...service, routes: [] },
      [cache]: { ...service, name: cache, routes: [] },
    },
  };
  expect(Object.keys(mergeAppliedPlan(previous, incoming).services)).toEqual(["web", "app", "cache"]);
});

test("a selected apply keeps untouched siblings and their historical process identities", () => {
  // Given an applied record with two services and a desired plan naming only web.
  const db = ServiceName.make("db");
  const previous = {
    ...plan,
    services: {
      web: {
        ...service,
        user: "root",
        processUser: { source: "user" as const, user: "root" },
      },
      db: {
        ...service,
        name: db,
        user: "120:121",
        processUser: { source: "project-user" as const, user: "1000:1000" },
      },
    },
  };
  const incoming = {
    ...plan,
    services: {
      web: {
        ...service,
        user: "app",
        processUser: { source: "user" as const, user: "app" },
      },
    },
  };

  // When the provider merges the selected service into the applied record.
  const merged = mergeAppliedPlan(previous, incoming);

  // Then web takes the new identity while db keeps what its container runs.
  expect(merged.services[ServiceName.make("web")]?.processUser).toEqual({ source: "user", user: "app" });
  expect(merged.services[db]?.processUser).toEqual({ source: "project-user", user: "1000:1000" });
});
