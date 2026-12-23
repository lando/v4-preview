import { describe, expect, test } from "bun:test";
import { ROUTE_PRIORITY_HTTPS_UPGRADE, type RoutePlan, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";

import {
  HTTPS_UPGRADE_PORT_ACTION,
  HTTPS_UPGRADE_SERVICE,
  httpsUpgradeIndexes,
  httpsUpgradeMiddlewareName,
  httpsUpgradeRouterName,
} from "../src/https-upgrade.ts";
import {
  DEFAULT_AUTHORITY_PORTS,
  persistedAuthorities,
  renderTraefikDynamicConfig,
  routeNamespace,
} from "../src/routing.ts";
import { routeOwner } from "./route-owner-fixture.ts";

const makeRoute = (overrides: Partial<RoutePlan> = {}): RoutePlan => ({
  hostname: "app.demo.lndo.site",
  scheme: "https",
  priority: 65_540,
  service: ServiceName.make("web"),
  backend: { service: ServiceName.make("web"), protocol: "http", port: 8080 },
  ...overrides,
});

const ParsedUpgradeConfig = Schema.Struct({
  http: Schema.Struct({
    routers: Schema.Record(
      Schema.String,
      Schema.Struct({
        rule: Schema.String,
        entryPoints: Schema.Array(Schema.String),
        priority: Schema.Number,
        service: Schema.String,
        middlewares: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
    middlewares: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
    ),
  }),
});

describe("httpsUpgradeIndexes", () => {
  test("selects HTTPS-only routes and skips both-scheme or same-match HTTP routes", () => {
    const routes: readonly RoutePlan[] = [
      makeRoute({ hostname: "only.demo.lndo.site", scheme: "https" }),
      makeRoute({ hostname: "both.demo.lndo.site", scheme: "both" }),
      makeRoute({ hostname: "paired.demo.lndo.site", scheme: "https" }),
      makeRoute({ hostname: "paired.demo.lndo.site", scheme: "http" }),
      makeRoute({ hostname: "nested.demo.lndo.site", pathPrefix: "/api", scheme: "https" }),
      makeRoute({ hostname: "nested.demo.lndo.site", scheme: "http" }),
      makeRoute({ hostname: "*.wild.demo.lndo.site", pathPrefix: "/v1", scheme: "https", priority: 5 }),
    ];

    expect(httpsUpgradeIndexes(routes)).toEqual([0, 4, 6]);
  });
});

describe("renderTraefikDynamicConfig HTTPS upgrade companion", () => {
  test("renders companion with byte-identical rule line, priority 2, and one live env action", () => {
    const owner = routeOwner("wp-demo");
    const namespace = routeNamespace(owner);
    const route = makeRoute({
      hostname: "*.wp-demo.lndo.site",
      pathPrefix: "/wp-admin",
      priority: 11,
      filters: [{ kind: "requestHeader", header: "X-Hostile", value: "Hello {{ name }}" }],
    });

    const yaml = renderTraefikDynamicConfig([route], owner);
    const lines = yaml.split("\n");
    const httpsKey = `    ${namespace}0-https:`;
    const upgradeKey = `    ${httpsUpgradeRouterName(namespace, 0)}:`;
    const httpsRuleLine = lines[lines.indexOf(httpsKey) + 1];
    const upgradeRuleLine = lines[lines.indexOf(upgradeKey) + 1];

    expect(httpsRuleLine).toBeDefined();
    expect(upgradeRuleLine).toBe(httpsRuleLine);
    // Only the one Lando-authored env action contains raw `{{`.
    expect(yaml.match(/\{\{/g)).toHaveLength(1);
    expect(yaml).toContain(HTTPS_UPGRADE_PORT_ACTION);

    const parsed = Schema.decodeUnknownSync(ParsedUpgradeConfig)(Bun.YAML.parse(yaml));
    const upgrade = parsed.http.routers[httpsUpgradeRouterName(namespace, 0)];
    expect(upgrade).toEqual({
      rule: parsed.http.routers[`${namespace}0-https`]?.rule ?? "",
      entryPoints: ["web", "web-published"],
      priority: ROUTE_PRIORITY_HTTPS_UPGRADE,
      service: HTTPS_UPGRADE_SERVICE,
      middlewares: [httpsUpgradeMiddlewareName(namespace)],
    });
    expect(parsed.http.middlewares?.[httpsUpgradeMiddlewareName(namespace)]).toEqual({
      redirectScheme: { scheme: "https", port: HTTPS_UPGRADE_PORT_ACTION },
    });
  });

  test("persistedAuthorities ignores companion upgrade routers", () => {
    const owner = routeOwner("https-only");
    const yaml = renderTraefikDynamicConfig([makeRoute({ hostname: "only.demo.lndo.site" })], owner);

    expect(persistedAuthorities(yaml, DEFAULT_AUTHORITY_PORTS)).toEqual([
      { scheme: "https", hostname: "only.demo.lndo.site", port: DEFAULT_AUTHORITY_PORTS.https },
    ]);
  });
});
