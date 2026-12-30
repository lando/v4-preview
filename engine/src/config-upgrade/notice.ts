import type { ConfigUpgradeListing } from "@lando/sdk/schema";

/** Human text for the combined start notice. JSON and other machine formats skip this. */
export const formatConfigUpgradeNotice = (listings: ReadonlyArray<ConfigUpgradeListing>): string => {
  const lines = [
    "Recommended Landofile upgrades:",
    ...listings.flatMap((listing) => [
      `- ${listing.id}: ${listing.reason}`,
      `  Run \`${listing.command}\` to apply it.`,
    ]),
    "Hide a notice with `lando app:config:upgrade <id> --dismiss`.",
  ];
  return lines.join("\n");
};
