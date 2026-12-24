import { type ConfigResult, ConfigResultSchema } from "@lando/engine/operations/config";
import { structuralRedaction } from "@lando/sdk/command-result";
import { isPlainRecord } from "@lando/sdk/landofile";
import { GlobalConfigView } from "@lando/sdk/schema";
import { type UiKvItem, uiCode, uiDocument, uiKv, uiText } from "@lando/sdk/ui";
import { TELEMETRY_RETENTION_POLICY_DOC } from "@lando/telemetry/policy";
import { Schema } from "effect";
import { type RenderContext, uiDocumentResult } from "../renderer-boundary";
import { presentConfigKeyDescription } from "./config-key-render";
import { configRedactionTokens, maskSelectedValue } from "./config-redaction";
import {
  type ConfigPresentation,
  presentConfigValue,
  renderConfigPresentation,
  resultDocument,
  resultUiDocument,
} from "./config-text";
import { presentConfigWriteResult } from "./config-write-render";
import { formatConfigValueYaml, panelRedactor, pruneConfigValue } from "./config-yaml";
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
  schema: Schema.Top,
  redact: NonNullable<RenderContext["redact"]>,
): ConfigPresentation => {
  if (value === null || value === undefined || typeof value !== "object")
    return value === undefined ? "" : String(value);
  const table = resultDocument((result) => formatTable(viewedConfig(result)));
  if (Array.isArray(value)) return table;
  const pruned = pruneConfigValue(value);
  const record = isPlainRecord(pruned) ? pruned : (value as Record<string, unknown>);
  const count = isPlainRecord(pruned) ? countConfigEntries(pruned) : Object.keys(record).length;
  return resultUiDocument(
    uiDocument({
      title,
      tone: "info",
      blocks: [
        count === 0
          ? uiText("No config entries.", { dim: true })
          : uiCode(formatConfigValueYaml(record, schema, redact), { language: "yaml" }),
      ],
      footer: count === 0 ? sourceLabel : `${countLabel(count, "setting")} · ${sourceLabel}`,
    }),
    table,
  );
};

export const presentConfigResult = (
  result: ConfigResult,
  redact: NonNullable<RenderContext["redact"]>,
): ConfigPresentation => {
  if (result.subcommand === "describe") return presentConfigKeyDescription(result, "config.yml");
  if (result.subcommand === "get" || (result.subcommand === "view" && result.key !== undefined))
    return presentConfigValue(result.value, formatTable);
  if ("config" in result || "raw" in result) {
    return presentConfigView(
      "Lando config",
      result.raw ?? result.config,
      result.raw !== undefined ? "raw" : "resolved",
      result.raw !== undefined ? Schema.Unknown : GlobalConfigView,
      redact,
    );
  }
  const writeResult = presentConfigWriteResult({
    file: result.configPath ?? "",
    subcommand: result.subcommand,
    key: result.key,
    value: result.value,
    changed: result.changed,
    affectedPaths: "affectedPaths" in result ? result.affectedPaths : undefined,
    dryRun: result.dryRun,
    merged: result.merged,
    editSavedLabel: "config",
  });
  if (writeResult !== undefined) return writeResult;
  if (result.telemetry !== undefined) {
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
  const target = result.value !== undefined ? result.value : (result.raw ?? result.config ?? {});
  return presentConfigView("Lando config", target, "resolved", Schema.Unknown, redact);
};

/** Only a raw read shows authored data; every other value has its config.yml type. */
export const maskConfigSelection = (result: ConfigResult, source?: "raw" | "resolved"): ConfigResult =>
  maskSelectedValue(result, source === "raw" ? undefined : structuralRedaction(GlobalConfigView));

export const renderConfigResult = (result: ConfigResult, ctx?: RenderContext): string => {
  const masked = maskConfigSelection(result);
  return renderConfigPresentation(
    presentConfigResult(masked, panelRedactor(ctx)),
    ConfigResultSchema,
    masked,
    ctx,
    configRedactionTokens(masked),
  );
};
