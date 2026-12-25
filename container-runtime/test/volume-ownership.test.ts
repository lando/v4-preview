import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { podmanVolumeCreationLabels } from "../src/podman/bring-up.ts";
import { buildLandoVolumeFilters, volumeMatchesFilters } from "../src/podman/volume-prune.ts";
import { planVolumeFilters } from "../src/volume-ownership.ts";

const appRoot = AbsolutePath.make("/srv/apps/ownership");
const dataStore = { name: "ownership_database_data", scope: "app", kind: "data" } as const;
const cacheStore = { name: "lando-cache-npm", scope: "global", kind: "cache", key: "npm" } as const;

/** A plan as the planner stamps it: `root` is the canonical root and `identity` is derived from it. */
const plannedPlan: AppPlan = makeAppPlanFixture({
  id: AppId.make("ownership"),
  name: "ownership",
  slug: "ownership",
  root: appRoot,
  provider: ProviderId.make("lando"),
  identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
  services: {},
  stores: [dataStore, cacheStore],
});

/** The same app carried on a plan that lost `identity` (hand-built, or decoded from older state). */
const { identity: _identity, ...identitylessPlan } = plannedPlan;

const readerFilters = (plan: AppPlan, volumeClass: "cache" | "data") =>
  buildLandoVolumeFilters(plan.id, {
    providerId: plan.provider,
    ownerKey: appIdentityKey("owner", plan.root),
    volumeClasses: [volumeClass],
  });

describe("volume ownership selector", () => {
  test("a renamed app selects volumes labeled with its original data id", () => {
    const renamed: AppPlan = makeAppPlanFixture({
      ...plannedPlan,
      id: AppId.make("renamed"),
      identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot), dataName: "ownership" },
      primaryService: plannedPlan.primaryService,
    });
    const original = podmanVolumeCreationLabels(plannedPlan, dataStore);
    const written = podmanVolumeCreationLabels(renamed, dataStore);

    expect(written["dev.lando.app"]).toBe("ownership");
    expect(written["dev.lando.volume-selector"]).toBe(original["dev.lando.volume-selector"]);
    expect(volumeMatchesFilters(original, planVolumeFilters(renamed, ["data"]))).toBe(true);
  });
  test("app volume teardown excludes the global-owned SSH agent volume", () => {
    // Given
    const globalPlan: AppPlan = makeAppPlanFixture({
      ...identitylessPlan,
      id: AppId.make("global"),
      root: AbsolutePath.make("/lando/global"),
      primaryService: identitylessPlan.primaryService,
    });
    const labels = podmanVolumeCreationLabels(globalPlan, {
      name: "lando-ssh-agent",
      scope: "app",
      kind: "data",
    });
    // When
    const selected = volumeMatchesFilters(labels, readerFilters(plannedPlan, "data"));
    // Then
    expect(selected).toBe(false);
    expect(volumeMatchesFilters(labels, readerFilters(globalPlan, "data"))).toBe(true);
  });
  test("a selector written without identity.ownerKey is matched by the reading side", () => {
    const written = podmanVolumeCreationLabels(identitylessPlan, dataStore);

    expect(volumeMatchesFilters(written, readerFilters(identitylessPlan, "data"))).toBe(true);
  });

  test("the create path writes the owner label for every plan, identity or not", () => {
    const written = podmanVolumeCreationLabels(identitylessPlan, dataStore);

    expect(written["dev.lando.volume-owner"]).toBe(appRoot);
  });

  test("the selector's owner key is derived from the owner label it is written beside", () => {
    for (const plan of [plannedPlan, identitylessPlan]) {
      for (const store of [dataStore, cacheStore]) {
        const written = podmanVolumeCreationLabels(plan, store);
        const owner = written["dev.lando.volume-owner"] ?? "";

        expect(written["dev.lando.volume-selector"]?.split(":")[2]).toBe(appIdentityKey("owner", owner));
      }
    }
  });

  test("a plan that lost its identity writes exactly what the planned plan writes", () => {
    for (const store of [dataStore, cacheStore]) {
      expect(podmanVolumeCreationLabels(identitylessPlan, store)["dev.lando.volume-selector"]).toBe(
        podmanVolumeCreationLabels(plannedPlan, store)["dev.lando.volume-selector"],
      );
    }
  });

  test("creation ownership binds to the canonical identity, not the plan root", () => {
    const adopted: AppPlan = makeAppPlanFixture({
      ...plannedPlan,
      root: AbsolutePath.make("/srv/apps/symlinked"),
      identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
      primaryService: plannedPlan.primaryService,
    });
    const written = podmanVolumeCreationLabels(adopted, dataStore);

    expect(written["dev.lando.volume-owner"]).toBe(appRoot);
    expect(written["dev.lando.volume-selector"]).toBe(
      podmanVolumeCreationLabels(plannedPlan, dataStore)["dev.lando.volume-selector"],
    );
  });

  test("another app's volume is still rejected by the reading side", () => {
    const foreign = podmanVolumeCreationLabels(
      { ...identitylessPlan, id: AppId.make("other"), root: AbsolutePath.make("/srv/apps/other") },
      dataStore,
    );

    expect(volumeMatchesFilters(foreign, readerFilters(plannedPlan, "data"))).toBe(false);
  });
});
