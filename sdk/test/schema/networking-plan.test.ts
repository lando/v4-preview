import { describe, expect, test } from "bun:test";
import {
  LANDO_SHARED_CROSS_APP_NETWORK,
  NetworkingPlan,
  RoutePlan,
  ServiceName,
  ServiceNetworkAttachment,
  landoAppNetworkName,
  landoExternalNetworkNames,
  landoNetworkNames,
  landoNetworkingPlan,
  landoOwnedNetworkNames,
  landoRouterNetworkAliases,
  landoServiceNetworkAliases,
  landoServiceNetworkAttachments,
  landoSharedNetworkName,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

describe("NetworkingPlan schema", () => {
  test("decodes and round-trips a public service attachment", () => {
    const input = { name: "peer", aliases: ["api", "web.shop.internal"] };
    const attachment = Schema.decodeUnknownSync(ServiceNetworkAttachment)(input);
    expect(Schema.encodeSync(ServiceNetworkAttachment)(attachment)).toEqual(input);
  });
  test("rejects a non-string attachment alias", () => {
    const result = Schema.decodeUnknownResult(ServiceNetworkAttachment)({ name: "peer", aliases: [42] });
    expect(Result.isFailure(result)).toBe(true);
  });
  const authoredPlan = () => ({
    slug: "shop",
    networking: landoNetworkingPlan({
      slug: "shop",
      serviceNames: ["web", "db"],
      sharedCrossAppNetwork: true,
      bridgeAliases: { web: ["www", "web"], db: [] },
      authoredNetworks: [
        { key: "peer", external: true, name: "sibling_net", members: { web: ["api", "api"] } },
        { key: "extra", external: false, driver: "custom", members: { web: [] } },
        { key: "unnamed", external: true, members: { web: [] } },
      ],
    }),
  });
  test("derives authored names, drivers, aliases and bridge aliases", () => {
    const plan = Schema.decodeUnknownSync(NetworkingPlan)(authoredPlan().networking);
    expect(plan.perAppBridge?.aliases).toEqual({ [ServiceName.make("web")]: ["www", "web"] });
    expect(plan.authoredNetworks).toEqual([
      {
        key: "peer",
        name: "sibling_net",
        external: true,
        members: { [ServiceName.make("web")]: { aliases: ["web.shop.internal", "api"] } },
      },
      {
        key: "extra",
        name: "lando-shop_extra",
        external: false,
        driver: "custom",
        members: { [ServiceName.make("web")]: { aliases: ["web.shop.internal"] } },
      },
      {
        key: "unnamed",
        name: "unnamed",
        external: true,
        members: { [ServiceName.make("web")]: { aliases: ["web.shop.internal"] } },
      },
    ]);
  });
  test("attaches members in bridge, shared, authored order and deduplicates aliases", () => {
    expect(landoServiceNetworkAttachments(authoredPlan(), { name: ServiceName.make("web") })).toEqual([
      { name: "lando-shop", aliases: ["web", "www"] },
      { name: "lando_bridge_network", aliases: ["web.shop.internal"] },
      { name: "sibling_net", aliases: ["web.shop.internal", "api"] },
      { name: "lando-shop_extra", aliases: ["web.shop.internal"] },
      { name: "unnamed", aliases: ["web.shop.internal"] },
    ]);
  });
  test("preserves shared-membership attachment bytes", () => {
    // Given
    const plan = {
      slug: "shop",
      networking: landoNetworkingPlan({
        slug: "shop",
        serviceNames: ["web"],
        sharedCrossAppNetwork: true,
      }),
    };
    // When
    const bytes = JSON.stringify(landoServiceNetworkAttachments(plan, { name: ServiceName.make("web") }));
    // Then
    expect(bytes).toBe(
      '[{"name":"lando-shop","aliases":["web"]},{"name":"lando_bridge_network","aliases":["web.shop.internal"]}]',
    );
  });
  test("keeps nonmembers on the app and shared networks only", () => {
    expect(landoServiceNetworkAttachments(authoredPlan(), { name: ServiceName.make("db") })).toEqual([
      { name: "lando-shop", aliases: ["db"] },
      { name: "lando_bridge_network", aliases: ["db.shop.internal"] },
    ]);
  });
  test("adds the qualified bridge alias before authored aliases without shared membership", () => {
    // Given
    const plan = {
      slug: "shop",
      networking: landoNetworkingPlan({
        slug: "shop",
        serviceNames: ["web"],
        sharedCrossAppNetwork: false,
        bridgeAliases: { web: ["frontend", "web.shop.internal", "web"] },
      }),
    };
    // When
    const attachments = landoServiceNetworkAttachments(plan, { name: ServiceName.make("web") });
    // Then
    expect(attachments).toEqual([{ name: "lando-shop", aliases: ["web", "web.shop.internal", "frontend"] }]);
  });
  test("inventories owned, external and all network names separately", () => {
    const plan = authoredPlan();
    expect(landoOwnedNetworkNames(plan)).toEqual(["lando-shop", "lando-shop_extra"]);
    expect(landoExternalNetworkNames(plan)).toEqual(["sibling_net", "unnamed"]);
    expect(landoNetworkNames(plan)).toEqual([
      "lando-shop",
      "lando_bridge_network",
      "sibling_net",
      "lando-shop_extra",
      "unnamed",
    ]);
  });
  test("decodes a plan with per-app bridge and shared cross-app membership", () => {
    const decoded = Schema.decodeUnknownSync(NetworkingPlan)({
      perAppBridge: { name: "lando-shop", driver: "bridge" },
      sharedNetworkMembership: {
        name: "lando_bridge_network",
        aliases: { web: ["web.shop.internal"] },
      },
    });
    expect(decoded.perAppBridge?.name).toBe("lando-shop");
    expect(decoded.sharedNetworkMembership?.name).toBe("lando_bridge_network");
    expect(decoded.sharedNetworkMembership?.aliases[ServiceName.make("web")]).toEqual(["web.shop.internal"]);
  });

  test("decodes a per-app-only plan (no shared membership)", () => {
    const decoded = Schema.decodeUnknownSync(NetworkingPlan)({
      perAppBridge: { name: "lando-shop" },
    });
    expect(decoded.perAppBridge?.name).toBe("lando-shop");
    expect(decoded.sharedNetworkMembership).toBeUndefined();
  });

  test("rejects a plan missing the required per-app bridge", () => {
    const result = Schema.decodeUnknownResult(NetworkingPlan)({
      sharedNetworkMembership: { name: "lando_bridge_network", aliases: {} },
    });
    expect(Result.isFailure(result)).toBe(true);
  });
});

describe("landoNetworkingPlan builder", () => {
  test("includes shared cross-app membership when the provider supports it", () => {
    const plan = landoNetworkingPlan({
      slug: "shop",
      serviceNames: ["web", "db"],
      sharedCrossAppNetwork: true,
    });
    expect(plan.perAppBridge).toEqual({ name: "lando-shop", driver: "bridge" });
    expect(plan.sharedNetworkMembership?.name).toBe(LANDO_SHARED_CROSS_APP_NETWORK);
    expect(plan.sharedNetworkMembership?.aliases).toEqual({
      [ServiceName.make("web")]: ["web.shop.internal"],
      [ServiceName.make("db")]: ["db.shop.internal"],
    });
  });

  test("adds configured service hostnames to shared cross-app aliases", () => {
    const plan = landoNetworkingPlan({
      slug: "global",
      serviceNames: ["mailpit"],
      sharedCrossAppNetwork: true,
      serviceHostnames: { mailpit: ["mailpit.global.internal", "smtp.global.internal"] },
    });

    expect(plan.sharedNetworkMembership?.aliases).toEqual({
      [ServiceName.make("mailpit")]: ["mailpit.global.internal", "smtp.global.internal"],
    });
  });

  test("omits shared membership when the provider lacks sharedCrossAppNetwork", () => {
    const plan = landoNetworkingPlan({
      slug: "shop",
      serviceNames: ["web"],
      sharedCrossAppNetwork: false,
    });
    expect(plan.perAppBridge).toEqual({ name: "lando-shop", driver: "bridge" });
    expect(plan.sharedNetworkMembership).toBeUndefined();
  });

  test("sanitizes the slug into a provider-safe per-app bridge name", () => {
    const plan = landoNetworkingPlan({
      slug: "my app/2",
      serviceNames: [],
      sharedCrossAppNetwork: true,
    });
    expect(plan.perAppBridge?.name).toBe("lando-my-app-2");
  });
});

describe("network resolver helpers consume the typed NetworkingPlan", () => {
  test("explicit shared-only membership never invents a private network from the slug", () => {
    const networking = Schema.decodeUnknownSync(NetworkingPlan)(
      landoNetworkingPlan({
        slug: "global",
        serviceNames: ["web"],
        sharedCrossAppNetwork: true,
        perAppBridge: false,
      }),
    );
    const plan = { slug: "global", networking };
    expect(networking.perAppBridge).toBeNull();
    expect(landoAppNetworkName(plan)).toBeUndefined();
    expect(landoNetworkNames(plan)).toEqual([LANDO_SHARED_CROSS_APP_NETWORK]);
    expect(landoServiceNetworkAliases(plan, { name: ServiceName.make("web") })).toEqual([
      "web.global.internal",
    ]);
  });
  const customPlan = {
    slug: "shop",
    networking: {
      perAppBridge: { name: "custom-app-net", driver: "bridge" },
      sharedNetworkMembership: {
        name: "custom-shared-net",
        aliases: { web: ["web.custom.internal"] },
      },
    },
  } as const;

  test("landoAppNetworkName reads the plan's per-app bridge name", () => {
    expect(landoAppNetworkName(customPlan)).toBe("custom-app-net");
  });

  test("landoNetworkNames returns the plan's per-app + shared network names", () => {
    expect(landoNetworkNames(customPlan)).toEqual(["custom-app-net", "custom-shared-net"]);
  });

  test("landoSharedNetworkName reads the plan's shared network name", () => {
    expect(landoSharedNetworkName(customPlan)).toBe("custom-shared-net");
  });

  test("landoServiceNetworkAliases reads the plan's cross-app aliases", () => {
    expect(landoServiceNetworkAliases(customPlan, { name: ServiceName.make("web") })).toEqual([
      "web.shop.internal",
      "web.custom.internal",
    ]);
  });

  test("a plan that joins no shared network resolves to per-app bridge only", () => {
    const isolated = {
      slug: "shop",
      networking: { perAppBridge: { name: "lando-shop", driver: "bridge" } },
    } as const;
    expect(landoNetworkNames(isolated)).toEqual(["lando-shop"]);
    expect(landoSharedNetworkName(isolated)).toBeUndefined();
    expect(landoServiceNetworkAliases(isolated, { name: ServiceName.make("web") })).toEqual([]);
  });
});

describe("network resolver helpers fall back to slug derivation (legacy plans)", () => {
  const legacyPlan = { slug: "shop" } as const;

  test("landoAppNetworkName derives lando-<slug>", () => {
    expect(landoAppNetworkName(legacyPlan)).toBe("lando-shop");
  });

  test("landoNetworkNames includes the shared network by default", () => {
    expect(landoNetworkNames(legacyPlan)).toEqual(["lando-shop", LANDO_SHARED_CROSS_APP_NETWORK]);
  });

  test("landoServiceNetworkAliases derives <service>.<slug>.internal", () => {
    expect(landoServiceNetworkAliases(legacyPlan, { name: ServiceName.make("web") })).toEqual([
      "web.shop.internal",
    ]);
  });
});

describe("landoRouterNetworkAliases", () => {
  const route = (hostname: string) =>
    Schema.decodeUnknownSync(RoutePlan)({
      hostname,
      scheme: "https",
      service: "web",
      backend: { service: "web", protocol: "http", port: 80 },
    });

  test("answers each exact route hostname once, lower-cased, in route order", () => {
    const routes = [
      route("Shop.LNDO.site"),
      route("api.shop.lndo.site"),
      route("shop.lndo.site"),
      route("API.shop.lndo.site"),
    ];
    expect(landoRouterNetworkAliases([{ routes }])).toEqual(["shop.lndo.site", "api.shop.lndo.site"]);
  });

  test("a wildcard route names no host, so it contributes no alias", () => {
    const routes = [route("*.shop.lndo.site"), route("preview-*.shop.lndo.site"), route("shop.lndo.site")];
    expect(landoRouterNetworkAliases([{ routes }])).toEqual(["shop.lndo.site"]);
    expect(landoRouterNetworkAliases([{ routes: [route("*.shop.lndo.site")] }])).toEqual([]);
  });

  test("route-free plans add no router aliases", () => {
    expect(landoRouterNetworkAliases([{ routes: [] }])).toEqual([]);
    expect(landoRouterNetworkAliases([])).toEqual([]);
  });

  test("the union covers every plan's exact names once, in plan order", () => {
    const shop = { routes: [route("shop.lndo.site"), route("api.shop.lndo.site")] };
    const blog = {
      routes: [route("Blog.lndo.site"), route("*.blog.lndo.site"), route("API.shop.lndo.site")],
    };
    expect(landoRouterNetworkAliases([shop, { routes: [] }, blog])).toEqual([
      "shop.lndo.site",
      "api.shop.lndo.site",
      "blog.lndo.site",
    ]);
  });
});
