import { canonicalJson } from "@lando/sdk/digest";
import type {
  ConfigUpgrade,
  ConfigUpgradeListing,
  ConfigUpgradeStatus,
  NamedLandofile,
} from "@lando/sdk/schema";
import { matchUpgradeServices } from "./match.ts";
import type { ConfigUpgradeReceipts } from "./state.ts";

export interface EvaluatedUpgrade {
  readonly upgrade: ConfigUpgrade;
  readonly listing: ConfigUpgradeListing;
}

const commandFor = (id: string): string => `lando app:config:upgrade ${id}`;

const changeKey = (service: string, path: string): string => `${service}\0${path}`;

const changeValue = (value: unknown): string => canonicalJson(value ?? null);

/** Deduplicate identical path+value writes; mark distinct values on the same path as conflicting. */
export const evaluateConfigUpgrades = (
  landofile: NamedLandofile,
  entries: ReadonlyArray<ConfigUpgrade>,
  receipts: ConfigUpgradeReceipts,
): ReadonlyArray<EvaluatedUpgrade> => {
  const matched = entries
    .map((upgrade) => ({ upgrade, services: matchUpgradeServices(landofile, upgrade) }))
    .filter(({ services }) => services.length > 0)
    .sort((left, right) => left.upgrade.id.localeCompare(right.upgrade.id));

  const owners = new Map<string, { readonly id: string; readonly value: string }>();
  const conflicting = new Set<string>();
  const duplicateOf = new Set<string>();

  for (const { upgrade, services } of matched) {
    let uncovered = false;
    for (const { name } of services) {
      for (const change of upgrade.changes) {
        const key = changeKey(name, change.path);
        const value = changeValue(change.value);
        const owner = owners.get(key);
        if (owner === undefined) {
          owners.set(key, { id: upgrade.id, value });
          uncovered = true;
          continue;
        }
        if (owner.value === value) continue;
        conflicting.add(owner.id);
        conflicting.add(upgrade.id);
        uncovered = true;
      }
    }
    if (!uncovered) duplicateOf.add(upgrade.id);
  }

  const listings: EvaluatedUpgrade[] = [];
  for (const { upgrade, services } of matched) {
    if (duplicateOf.has(upgrade.id)) continue;
    const dismissed = receipts.dismissed.includes(upgrade.id);
    const status: ConfigUpgradeStatus = conflicting.has(upgrade.id)
      ? "conflicting"
      : dismissed
        ? "dismissed"
        : "pending";
    listings.push({
      upgrade,
      listing: {
        id: upgrade.id,
        reason: upgrade.reason,
        ...(upgrade.docsUrl === undefined ? {} : { docsUrl: upgrade.docsUrl }),
        rebuild: upgrade.rebuild,
        services: services.map(({ name }) => name),
        status,
        command: commandFor(upgrade.id),
      },
    });
  }
  return listings;
};

export const pendingNoticeUpgrades = (
  evaluated: ReadonlyArray<EvaluatedUpgrade>,
  receipts: ConfigUpgradeReceipts,
): ReadonlyArray<ConfigUpgradeListing> =>
  evaluated
    .map(({ listing }) => listing)
    .filter((listing) => listing.status === "pending" && !receipts.shown.includes(listing.id));
