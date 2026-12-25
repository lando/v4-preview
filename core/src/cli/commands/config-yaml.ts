import { isPlainRecord } from "@lando/sdk/landofile";
import { emitYamlDocument } from "@lando/sdk/yaml";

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

const jsonFallback = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? String(item) : item), 2) ?? String(value);

/** Format an already masked config or layer value as panel YAML with safe JSON/string fallback. */
export const formatConfigValueYaml = (masked: unknown): string => {
  const value = pruneConfigValue(masked);
  try {
    return emitYamlDocument(value, { blockText: true }).slice(0, -1);
  } catch {
    return jsonFallback(value);
  }
};
