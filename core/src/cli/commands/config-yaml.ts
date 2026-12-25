import { emitLandofileYaml, isPlainRecord } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Result, Schema } from "effect";

/** Recursively strip `undefined` properties (replacing array holes with `null`) with cycle protection. */
export const pruneConfigValue = (value: unknown, seen = new WeakSet<object>()): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : pruneConfigValue(item, seen)));
    }
    if (isPlainRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) out[k] = pruneConfigValue(v, seen);
      }
      return out;
    }
    return value;
  } finally {
    seen.delete(value);
  }
};

const safeStringifyFallback = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
};

/** Format any config/layer value as YAML with safe JSON/string fallback. */
export const formatConfigValueYaml = (value: unknown): string => {
  try {
    const clean = pruneConfigValue(value);
    try {
      return emitYamlDocument(clean).trimEnd();
    } catch {
      return safeStringifyFallback(clean);
    }
  } catch {
    return safeStringifyFallback(value);
  }
};

/** Format a resolved/merged Landofile shape as canonical Landofile YAML with safe fallback. */
export const formatResolvedLandofileYaml = (landofile: LandofileShape): string => {
  const encoded = Schema.encodeUnknownResult(LandofileShape)(landofile);
  const record =
    Result.isSuccess(encoded) && isPlainRecord(encoded.success)
      ? { ...encoded.success }
      : isPlainRecord(landofile)
        ? { ...landofile }
        : {};
  try {
    return emitLandofileYaml(record).trimEnd();
  } catch {
    return formatConfigValueYaml(record);
  }
};
