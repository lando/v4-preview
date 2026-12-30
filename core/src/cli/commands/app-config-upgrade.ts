import type { ConfigUpgradeCommandResult, ConfigUpgradeListing } from "@lando/sdk/schema";
import { type UiRow, type UiTone, uiDocument, uiRows, uiVerdict } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

const listLine = (upgrade: ConfigUpgradeListing): string =>
  `${upgrade.id}  ${upgrade.status}  ${upgrade.services.join(",") || "(none)"}\n  ${upgrade.reason}\n  ${upgrade.command}`;

const statusTone = (status: ConfigUpgradeListing["status"]): UiTone => {
  switch (status) {
    case "conflicting":
      return "warn";
    case "dismissed":
      return "skipped";
    default:
      return "info";
  }
};

const listRows = (upgrades: ReadonlyArray<ConfigUpgradeListing>): ReadonlyArray<UiRow> =>
  upgrades.map((upgrade) => ({
    label: upgrade.id,
    tone: statusTone(upgrade.status),
    value: upgrade.status,
    detail: upgrade.reason,
    remedy: upgrade.command,
    fields: [{ label: "services", value: upgrade.services.join(",") || "(none)" }],
  }));

const formatConfigUpgradePlain = (result: ConfigUpgradeCommandResult): string => {
  if ("upgrades" in result) {
    if (result.upgrades.length === 0) return "No recommended Landofile upgrades.";
    return result.upgrades.map(listLine).join("\n");
  }
  if ("dismissed" in result) return `Hid the start notice for ${result.id}.`;
  if (result.dryRun) {
    return result.changed ? `Would update ${result.file}.` : `Would leave ${result.file} unchanged.`;
  }
  if (!result.changed) return `No Landofile changes for ${result.id}.`;
  return result.rebuild ? `Updated ${result.file}.\nRun lando rebuild to use it.` : `Updated ${result.file}.`;
};

export const renderConfigUpgradeResult = (
  result: ConfigUpgradeCommandResult,
  ctx?: RenderContext,
): string => {
  const plain = formatConfigUpgradePlain(result);
  if ("upgrades" in result) {
    if (result.upgrades.length === 0) {
      return renderUiResult(
        uiVerdict({ title: "No recommended Landofile upgrades", tone: "ok" }),
        ctx,
        plain,
      );
    }
    return renderUiResult(
      uiDocument({
        title: "Config upgrades",
        tone: result.upgrades.some((upgrade) => upgrade.status === "conflicting") ? "warn" : "info",
        blocks: [uiRows(listRows(result.upgrades))],
      }),
      ctx,
      plain,
    );
  }
  if ("dismissed" in result) {
    return renderUiResult(
      uiVerdict({
        title: "Notice hidden",
        tone: "ok",
        kv: [{ label: "Upgrade", value: result.id }],
      }),
      ctx,
      plain,
    );
  }
  const unchanged = !result.changed;
  return renderUiResult(
    uiVerdict({
      title: result.dryRun
        ? unchanged
          ? "Config unchanged"
          : "Config upgrade (dry run)"
        : unchanged
          ? "Config unchanged"
          : "Config updated",
      tone: unchanged ? "info" : "ok",
      ...(!result.dryRun ? { variant: "compact" as const } : {}),
      kv: [{ label: "File", value: result.file }],
      notes: result.rebuild && result.changed && !result.dryRun ? ["Run lando rebuild to use it."] : [],
    }),
    ctx,
    plain,
  );
};
