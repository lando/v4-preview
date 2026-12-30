import type { LandoPluginModule } from "@lando/sdk/plugins";
import { type ConfigUpgrade, PluginManifest } from "@lando/sdk/schema";
import { Schema } from "effect";

export const FIXTURE_UPGRADE_ID = "fixture.example-env";

const fixtureAppliesTo = {
  serviceTypes: ["php"],
  versions: ["8.3"],
  fields: { "environment.LANDO_FIXTURE_UPGRADE": { absent: true as const } },
  image: "stock" as const,
};

/** Declarative plugin entry used by tests. Not a shipped PHP/trixie upgrade. */
export const fixtureUpgrade: ConfigUpgrade = {
  id: FIXTURE_UPGRADE_ID,
  reason: "Set a fixture environment key on matching PHP 8.3 services.",
  docsUrl: "https://example.invalid/fixture-upgrade",
  appliesTo: fixtureAppliesTo,
  changes: [{ op: "set", path: "environment.LANDO_FIXTURE_UPGRADE", value: "1" }],
  rebuild: true,
};

export const fixtureUpgradeConflict: ConfigUpgrade = {
  id: "fixture.example-env-other",
  reason: "A second recommendation that writes a different value at the same path.",
  appliesTo: fixtureAppliesTo,
  changes: [{ op: "set", path: "environment.LANDO_FIXTURE_UPGRADE", value: "2" }],
  rebuild: false,
};

export const fixtureUpgradeDuplicate: ConfigUpgrade = {
  id: "fixture.example-env-dup",
  reason: "An identical write that listing must drop.",
  appliesTo: fixtureAppliesTo,
  changes: fixtureUpgrade.changes,
  rebuild: true,
};

export const fixtureUpgradePartial: ConfigUpgrade = {
  id: "fixture.example-env-extra",
  reason: "The same env key plus a second unmatched path.",
  appliesTo: fixtureAppliesTo,
  changes: [...fixtureUpgrade.changes, { op: "set", path: "environment.LANDO_FIXTURE_EXTRA", value: "1" }],
  rebuild: true,
};

export const fixtureUpgradePartialConflict: ConfigUpgrade = {
  id: "fixture.example-env-split",
  reason: "Shares one path and conflicts on another.",
  appliesTo: fixtureAppliesTo,
  changes: [...fixtureUpgrade.changes, { op: "set", path: "environment.LANDO_FIXTURE_EXTRA", value: "2" }],
  rebuild: false,
};

export const fixturePluginManifest = Schema.decodeSync(PluginManifest)({
  name: "@lando/fixture-upgrade",
  version: "1.0.0",
  api: 4,
});

export const fixturePluginModule = (
  upgrades: ReadonlyArray<ConfigUpgrade> = [fixtureUpgrade],
): LandoPluginModule => ({
  name: fixturePluginManifest.name,
  manifest: fixturePluginManifest,
  configUpgrades: upgrades,
});
