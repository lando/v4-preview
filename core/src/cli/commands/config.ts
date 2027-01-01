import { type ConfigResult, ConfigResultSchema } from "@lando/engine/operations/config";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type UiKvItem, uiCode, uiDocument, uiKv, uiText } from "@lando/sdk/ui";
import { TELEMETRY_RETENTION_POLICY_DOC } from "@lando/telemetry/policy";
import { type RenderContext, uiDocumentResult } from "../renderer-boundary";
import { presentConfigKeyDescription } from "./config-key-render";
import { configRedactionTokens, maskSelectionByName } from "./config-redaction";
import {
  type ConfigPresentation,
  presentConfigValue,
  renderConfigPresentation,
  resultDocument,
  resultPanel,
} from "./config-text";
import { presentConfigWriteResult } from "./config-write-render";
import { formatConfigValueYaml, pruneConfigValue } from "./config-yaml";
import { countLabel } from "./panel-counts";

const flattenTableEntries = (value: Record<string, unknown>): ReadonlyArray<readonly [string, string]> => {
  const flat: Array<[string, string]> = [];
  const walk = (obj: Record<string, unknown>, prefix: string): void => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix === "" ? k : `${prefix}.${k}`;
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        walk(v as Record<string, unknown>, key);
      } else {
        flat.push([key, Array.isArray(v) ? JSON.stringify(v) : String(v)]);
      }
    }
  };
  walk(value, "");
  return flat;
};

const formatTable = (value: unknown): string => {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
    return value === undefined ? "" : String(value);
  }
  const flat = flattenTableEntries(value as Record<string, unknown>);
  const keyWidth = Math.max(3, ...flat.map(([k]) => k.length));
  const lines = [`${"KEY".padEnd(keyWidth)}  VALUE`];
  for (const [k, v] of flat) lines.push(`${k.padEnd(keyWidth)}  ${v}`);
  return lines.join("\n");
};

const countConfigEntries = (value: Record<string, unknown>): number => {
  let count = 0;
  for (const entry of Object.values(value)) {
    if (isPlainRecord(entry)) {
      count += Object.keys(entry).length === 0 ? 1 : countConfigEntries(entry);
    } else {
      count += 1;
    }
  }
  return count;
};

/** The value a view shows, read from an encoded result. */
const viewedConfig = (result: unknown): unknown =>
  isPlainRecord(result) ? (result.value ?? result.raw ?? result.config ?? {}) : undefined;

const presentConfigView = (
  title: string,
  value: unknown,
  sourceLabel: "raw" | "resolved",
): ConfigPresentation => {
  if (value === null || value === undefined || typeof value !== "object")
    return value === undefined ? "" : String(value);
  if (Array.isArray(value)) return resultDocument((result) => formatTable(viewedConfig(result)));
  return resultPanel((result) => {
    const viewed = viewedConfig(result);
    const pruned = pruneConfigValue(viewed);
    const count = isPlainRecord(pruned) ? countConfigEntries(pruned) : 0;
    return uiDocumentResult(
      uiDocument({
        title,
        tone: "info",
        blocks: [
          count === 0
            ? uiText("No config entries.", { dim: true })
            : uiCode(formatConfigValueYaml(pruned), { language: "yaml" }),
        ],
        footer: count === 0 ? sourceLabel : `${countLabel(count, "setting")} · ${sourceLabel}`,
      }),
      () => formatTable(viewed),
    );
  });
};

export const presentConfigResult = (result: ConfigResult): ConfigPresentation => {
  if (result.subcommand === "describe") return presentConfigKeyDescription(result, "config.yml");
  if (result.subcommand === "get" || (result.subcommand === "view" && result.key !== undefined))
    return presentConfigValue(result.value, formatTable);
  if ("config" in result || "raw" in result) {
    return presentConfigView(
      "Lando config",
      result.raw ?? result.config,
      result.raw !== undefined ? "raw" : "resolved",
    );
  }
  const writeResult = presentConfigWriteResult({
    file: result.configPath ?? "",
    subcommand: result.subcommand,
    key: result.key,
    changed: result.changed,
    affectedPaths: "affectedPaths" in result ? result.affectedPaths : undefined,
    dryRun: result.dryRun,
    merged: "merged" in result ? result.merged : undefined,
    editSavedLabel: "config",
  });
  if (writeResult !== undefined) return writeResult;
  if ("telemetry" in result && result.telemetry !== undefined) {
    const target = {
      telemetry: result.telemetry,
      ...(result.changed === undefined ? {} : { changed: result.changed }),
      ...(result.configPath === undefined ? {} : { configPath: result.configPath }),
      policy: TELEMETRY_RETENTION_POLICY_DOC,
    };
    const kv: UiKvItem[] = [
      {
        label: "Telemetry",
        value: `${result.telemetry.enabled ? "enabled" : "disabled"} (${result.telemetry.source})`,
        tone: result.telemetry.enabled ? "ok" : "skipped",
      },
      ...(result.changed === undefined ? [] : [{ label: "Changed", value: result.changed ? "yes" : "no" }]),
      ...(result.configPath === undefined ? [] : [{ label: "Config", value: result.configPath }]),
      { label: "Policy", value: TELEMETRY_RETENTION_POLICY_DOC },
    ];
    return uiDocumentResult(
      uiDocument({
        title: "Telemetry config",
        tone: "info",
        blocks: [uiKv(kv)],
      }),
      () => formatTable(target),
    );
  }
  const target = "value" in result && result.value !== undefined ? result.value : {};
  return presentConfigView("Lando config", target, "resolved");
};

export const renderConfigResult = (result: ConfigResult, ctx?: RenderContext): string => {
  const masked = maskSelectionByName(result);
  return renderConfigPresentation(
    presentConfigResult(masked),
    ConfigResultSchema,
    masked,
    ctx,
    configRedactionTokens(result),
  );
};
