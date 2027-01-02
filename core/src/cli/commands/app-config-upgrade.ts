import type {
  ConfigUpgradeApplyResult,
  ConfigUpgradeCommandResult,
  ConfigUpgradeListing,
} from "@lando/sdk/schema";
import { uiDocument, uiRows, uiVerdict } from "@lando/sdk/ui";
import { uiDocumentResult } from "../renderer-boundary";

export const configUpgradeChangeText = ({ op, path, value }: ConfigUpgradeListing["changes"][number]) =>
  op === "set" ? `set ${path} to ${JSON.stringify(value)}` : `unset ${path}`;

const detailLines = ({ reason, changes, conflictsWith, docsUrl }: ConfigUpgradeListing) => [
  reason,
  ...changes.map(configUpgradeChangeText),
  ...(conflictsWith === undefined ? [] : [`Conflicts with ${conflictsWith.join(", ")}; apply one of them.`]),
  ...(docsUrl === undefined ? [] : [docsUrl]),
];

const presentListing = (upgrades: readonly ConfigUpgradeListing[]) =>
  upgrades.length === 0
    ? uiDocumentResult(uiVerdict({ title: "No recommended Landofile upgrades", tone: "ok" }))
    : uiDocumentResult(
        uiDocument({
          title: "Config upgrades",
          tone: "info",
          blocks: [
            uiRows(
              upgrades.map((upgrade) => ({
                label: upgrade.id,
                tone: upgrade.status === "dismissed" ? "skipped" : "info",
                value: upgrade.status,
                detail: detailLines(upgrade).join("\n"),
                remedy: upgrade.command,
              })),
            ),
          ],
        }),
        () =>
          upgrades
            .map((upgrade) =>
              [`${upgrade.id} (${upgrade.status})`, ...detailLines(upgrade), upgrade.command].join("\n  "),
            )
            .join("\n"),
      );

const presentApplied = ({ filePath, changed, dryRun, changes }: ConfigUpgradeApplyResult) => {
  const next = changed && !dryRun ? ["Run `lando start` to use it."] : [];
  return uiDocumentResult(
    uiVerdict({
      title: !changed ? "Config unchanged" : dryRun ? "Config preview (dry run)" : "Config updated",
      tone: changed ? "ok" : "info",
      kv: [{ label: "File", value: filePath }],
      diff: changes.map(({ op, path, value }) =>
        op === "set"
          ? { kind: "add", path, after: JSON.stringify(value) }
          : { kind: "remove", path, before: JSON.stringify(value) },
      ),
      notes: next,
    }),
    () =>
      [
        `${filePath}: ${!changed ? "no changes" : dryRun ? "would change (dry run)" : "changed"}.`,
        ...changes.map((change) => `  ${configUpgradeChangeText(change)}`),
        ...next,
      ].join("\n"),
  );
};

export const renderConfigUpgradeResult = (result: ConfigUpgradeCommandResult) => {
  if ("upgrades" in result) return presentListing(result.upgrades);
  if ("dismissed" in result)
    return uiDocumentResult(
      uiVerdict({ title: `Dismissed ${result.id}`, tone: "ok", variant: "compact" }),
      () => `Dismissed ${result.id}.`,
    );
  return presentApplied(result);
};
