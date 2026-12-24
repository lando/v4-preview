import { expect, test } from "bun:test";
import { RoutePlan, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";
import { wildcardRouteTies } from "../../src/planner/wildcard-route-ties.ts";

const route = (
  hostname: string,
  service: string,
  extra: Partial<Pick<RoutePlan, "scheme" | "pathPrefix" | "filters">> = {},
): RoutePlan =>
  Schema.decodeUnknownSync(RoutePlan)({
    hostname,
    scheme: "https",
    service: ServiceName.make(service),
    backend: { service: ServiceName.make(service), protocol: "http", port: 80 },
    ...extra,
  });

const ties = (routes: readonly RoutePlan[], enabled = true) =>
  wildcardRouteTies({ routes, router: { enabled } }).map(({ route, other, scheme }) => [
    route.hostname,
    other.hostname,
    scheme,
  ]);

test.each([
  [
    "overlap",
    [route("*.app.site", "a"), route("b*.app.site", "b")],
    [["*.app.site", "b*.app.site", "https"]],
  ],
  [
    "share both schemes",
    [
      route("*.app.site", "a", { scheme: "http" }),
      route("*.app.site", "a", { scheme: "https" }),
      route("b*.app.site", "b", { scheme: "both" }),
    ],
    [["*.app.site", "b*.app.site", "both"]],
  ],
  [
    "share both schemes in a different order",
    [
      route("*.app.site", "a", { scheme: "http" }),
      route("b*.app.site", "b", { scheme: "both" }),
      route("*.app.site", "a", { scheme: "https" }),
    ],
    [["*.app.site", "b*.app.site", "both"]],
  ],
  [
    "overlap in one scheme only",
    [route("*.app.site", "a", { scheme: "both" }), route("b*.app.site", "b", { scheme: "http" })],
    [["*.app.site", "b*.app.site", "http"]],
  ],
  [
    "spell the root path differently",
    [route("*.app.site", "a", { pathPrefix: "/" }), route("b*.app.site", "b")],
    [["*.app.site", "b*.app.site", "https"]],
  ],
  [
    "differ only in filters",
    [
      route("*.app.site", "a"),
      route("b*.app.site", "a", { filters: [{ kind: "stripPrefix", prefix: "/x" }] }),
    ],
    [["*.app.site", "b*.app.site", "https"]],
  ],
  ["reach the same backend", [route("*.app.site", "a"), route("b*.app.site", "a")], []],
  ["never match one host", [route("*.app.site", "a"), route("*.b.app.site", "b")], []],
  [
    "have different path prefixes",
    [route("*.app.site", "a"), route("b*.app.site", "b", { pathPrefix: "/api" })],
    [],
  ],
  ["use different schemes", [route("*.app.site", "a"), route("b*.app.site", "b", { scheme: "http" })], []],
  ["include an exact hostname", [route("*.app.site", "a"), route("b.app.site", "b")], []],
])("wildcard routes that %s", (_label, routes, expected) => {
  expect(ties(routes)).toEqual(expected as string[][]);
});

test("reports nothing when the app's router is off", () => {
  expect(ties([route("*.app.site", "a"), route("b*.app.site", "b")], false)).toEqual([]);
});
