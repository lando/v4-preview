import type { ConfigResult } from "@lando/engine/operations/config";
import { uiDocument, uiTable } from "@lando/sdk/ui";
import { TELEMETRY_RETENTION_POLICY_DOC } from "@lando/telemetry/policy";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { renderConfigKeyDescription } from "./config-key-render";
import { renderConfigWriteResult } from "./config-write-render";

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

const renderConfigTable = (title: string, value: unknown, ctx?: RenderContext): string => {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
    return value === undefined ? "" : String(value);
  }
  const flat = flattenTableEntries(value as Record<string, unknown>);
  return renderUiResult(
    uiDocument({
      title,
      tone: "info",
      blocks: [
        uiTable(
          ["Key", "Value"],
          flat.map(([key, entryValue]) => [key, entryValue]),
          { empty: "No config entries." },
        ),
      ],
    }),
    ctx,
    () => formatTable(value),
  );
};

export const renderConfigResult = (result: ConfigResult, ctx?: RenderContext): string => {
  if (result.subcommand === "describe") return renderConfigKeyDescription(result, "config.yml", ctx);
  if (result.subcommand === "get" || (result.subcommand === "view" && result.key !== undefined))
    return formatTable(result.value);
  if ("config" in result || "raw" in result) {
    return renderConfigTable(
      result.raw !== undefined ? "Lando config (raw)" : "Lando config",
      result.raw ?? result.config,
      ctx,
    );
  }
  const writeResult = renderConfigWriteResult(
    {
      file: result.configPath ?? "",
      subcommand: result.subcommand,
      key: result.key,
      value: result.value,
      changed: result.changed,
      affectedPaths: "affectedPaths" in result ? result.affectedPaths : undefined,
      dryRun: result.dryRun,
      merged: result.merged,
      editSavedLabel: "config",
    },
    ctx,
  );
  if (writeResult !== undefined) return writeResult;
  const target =
    result.telemetry !== undefined
      ? {
          telemetry: result.telemetry,
          ...(result.changed === undefined ? {} : { changed: result.changed }),
          ...(result.configPath === undefined ? {} : { configPath: result.configPath }),
          policy: TELEMETRY_RETENTION_POLICY_DOC,
        }
      : result.value !== undefined
        ? result.value
        : (result.raw ?? result.config ?? {});
  return renderConfigTable(result.telemetry !== undefined ? "Telemetry config" : "Lando config", target, ctx);
};
