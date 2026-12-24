import { describe, expect, test } from "bun:test";
import { isWindowsMachineNetworkName } from "@lando/container-runtime/windows-machine-network-name";

import {
  AbsolutePath,
  type AppPlan,
  LANDO_SHARED_CROSS_APP_NETWORK,
  landoNetworkingPlan,
  landoSharedCrossAppNetworkName,
  planAppIdentity,
} from "@lando/sdk/schema";

import { windowsMachineNetworkPlan } from "../src/windows-machine-network.ts";

const plan = {
  id: "site",
  slug: "site",
  services: { web: { name: "web" }, database: { name: "database" } },
  networking: {
    perAppBridge: { name: "lando-site", driver: "bridge" },
    sharedNetworkMembership: {
      name: "lando_bridge_network",
      aliases: { web: ["web.site.internal"], database: ["database.site.internal"] },
    },
  },
} as unknown as AppPlan;

describe("Windows managed-machine physical network names", () => {
  test("renames owned authored networks while preserving external names, members and aliases", () => {
    // Given
    const logical = {
      ...plan,
      networking: landoNetworkingPlan({
        slug: plan.slug,
        serviceNames: ["web"],
        sharedCrossAppNetwork: true,
        bridgeAliases: { web: ["frontend"] },
        authoredNetworks: [
          { key: "extra", external: false, members: { web: ["alias"] } },
          { key: "sibling", external: true, name: "sibling_default", members: { web: ["shared-alias"] } },
        ],
      }),
    };
    // When
    const physical = windowsMachineNetworkPlan(logical, "2026-09-22T08:16:19Z");
    // Then
    expect(physical.networking?.authoredNetworks?.[0]?.name).toMatch(/^lando-vm-[0-9a-f]{12}-[0-9a-f]{12}$/u);
    expect(physical.networking?.authoredNetworks?.[0]?.members).toEqual(
      logical.networking.authoredNetworks?.[0]?.members,
    );
    expect(physical.networking?.authoredNetworks?.[1]).toEqual(logical.networking.authoredNetworks?.[1]);
    expect(physical.networking?.perAppBridge?.aliases).toEqual(logical.networking.perAppBridge?.aliases);
    expect(windowsMachineNetworkPlan(physical, "2026-09-22T08:16:19Z")).toEqual(physical);
    expect(
      windowsMachineNetworkPlan(logical, "2026-09-23T08:16:19Z").networking?.authoredNetworks?.[0]?.name,
    ).not.toBe(physical.networking?.authoredNetworks?.[0]?.name);
  });
  test("maps private and shared network names consistently for one machine", () => {
    const first = windowsMachineNetworkPlan(plan, "2026-09-22T08:16:19Z");
    const repeated = windowsMachineNetworkPlan(plan, "2026-09-22T08:16:19Z");
    expect(first.networking).toEqual(repeated.networking);
    expect(windowsMachineNetworkPlan(first, "2026-09-22T08:16:19Z").networking).toEqual(first.networking);
    expect(first.networking?.perAppBridge?.name).toMatch(/^lando-vm-[0-9a-f]{12}-[0-9a-f]{12}$/u);
    expect(first.networking?.sharedNetworkMembership?.name).toMatch(/^lando-vm-[0-9a-f]{12}-[0-9a-f]{12}$/u);
    expect(first.networking?.perAppBridge?.name).not.toBe(first.networking?.sharedNetworkMembership?.name);
    expect(first.networking?.sharedNetworkMembership?.aliases).toEqual(
      plan.networking?.sharedNetworkMembership?.aliases,
    );
    expect(first.services).toBe(plan.services);
  });

  test("recognizes a scoped shared network under any machine generation, and no other data root's", () => {
    // Given
    const dataRoot = AbsolutePath.make("C:\\Users\\u\\AppData\\Local\\Lando");
    const identity = { ...planAppIdentity({ root: AbsolutePath.make("C:\\site") }), dataRoot };
    const { networking: _unplanned, ...bare } = plan;
    const logical = landoSharedCrossAppNetworkName(dataRoot);
    for (const createdAt of ["2026-09-22T08:16:19Z", "2026-09-23T08:16:19Z"]) {
      // When
      const physical =
        windowsMachineNetworkPlan({ ...bare, identity }, createdAt).networking?.sharedNetworkMembership
          ?.name ?? "";
      // Then
      expect(physical).not.toBe(logical);
      expect(isWindowsMachineNetworkName(physical, logical)).toBe(true);
      expect(isWindowsMachineNetworkName(physical, landoSharedCrossAppNetworkName("C:\\other"))).toBe(false);
      expect(isWindowsMachineNetworkName(physical, LANDO_SHARED_CROSS_APP_NETWORK)).toBe(false);
    }
    expect(isWindowsMachineNetworkName(logical, logical)).toBe(false);
  });

  test("keeps the historical bridge recognizable in a scoped plan so bring-up still refuses it", () => {
    const identity = {
      ...planAppIdentity({ root: AbsolutePath.make("C:\\site") }),
      dataRoot: AbsolutePath.make("C:\\data"),
    };
    expect(
      windowsMachineNetworkPlan({ ...plan, identity }, "2026-09-22T08:16:19Z").networking
        ?.sharedNetworkMembership?.name,
    ).toBe(LANDO_SHARED_CROSS_APP_NETWORK);
  });

  test("global and app plans share one physical cross-app network", () => {
    const networking = plan.networking;
    if (networking === undefined) throw new Error("Network fixture missing");
    const global = {
      ...plan,
      id: "global",
      slug: "global",
      networking: { ...networking, perAppBridge: null },
    } as AppPlan;
    const app = windowsMachineNetworkPlan(plan, "2026-09-22T08:16:19Z");
    const globalPhysical = windowsMachineNetworkPlan(global, "2026-09-22T08:16:19Z");
    expect(app.networking?.sharedNetworkMembership?.name).toBe(
      globalPhysical.networking?.sharedNetworkMembership?.name,
    );
    expect(app.networking?.perAppBridge?.name).toBeDefined();
    expect(globalPhysical.networking?.perAppBridge).toBeNull();
  });
  test("a replacement machine gets distinct physical networks without changing logical aliases", () => {
    const old = windowsMachineNetworkPlan(plan, "2026-09-22T08:16:19Z");
    const next = windowsMachineNetworkPlan(plan, "2026-09-23T08:16:19Z");
    expect(next.networking?.perAppBridge?.name).not.toBe(old.networking?.perAppBridge?.name);
    expect(next.networking?.sharedNetworkMembership?.name).not.toBe(
      old.networking?.sharedNetworkMembership?.name,
    );
    expect(next.networking?.sharedNetworkMembership?.aliases).toEqual(
      old.networking?.sharedNetworkMembership?.aliases,
    );
    expect(() => windowsMachineNetworkPlan(old, "2026-09-23T08:16:19Z")).toThrow();
  });
});
