import { decodeLandofileSourceValue, emitLandofileYamlEither, isPlainRecord } from "@lando/sdk/landofile";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Result } from "effect";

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

/**
 * Panel YAML for an authored Landofile value in its encoded form, with merge directives as the tags they are written
 * as. A document the Landofile emitter refuses, such as one with a list inside a list, keeps its encoded form.
 */
export const formatAuthoredYaml = (masked: unknown): string => {
  if (typeof masked !== "object" || masked === null) return formatConfigValueYaml(masked);
  // The emitter takes only a map, and a selected value can be a list or a directive.
  const emitted = emitLandofileYamlEither(
    { value: decodeLandofileSourceValue(masked) },
    { blockText: true, explicitReset: true },
  );
  if (Result.isFailure(emitted)) return formatConfigValueYaml(masked);
  const [first = "", ...rest] = emitted.success.trimEnd().split("\n");
  const root = first.slice("value: ".length);
  return [...(root === "" ? [] : [root]), ...rest.map((line) => line.slice(2))].join("\n");
};
