import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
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

/**
 * Format a resolved Landofile shape as canonical Landofile YAML with safe fallback. A panel passes `redact` to
 * mask each value as complete text first: its code block is scanned again as one text, where a quote one value
 * leaves open would pair with a quote in the next value and expose what follows.
 */
export const formatResolvedLandofileYaml = (
  landofile: LandofileShape,
  redact?: (text: string) => string,
): string => {
  const encoded = Schema.encodeUnknownResult(LandofileShape)(landofile);
  const model =
    Result.isSuccess(encoded) && isPlainRecord(encoded.success)
      ? { ...encoded.success }
      : isPlainRecord(landofile)
        ? { ...landofile }
        : {};
  const masked =
    redact === undefined
      ? model
      : redactValueWithPolicy({ redactString: redact }, structuralRedaction(LandofileShape), model);
  const record = isPlainRecord(masked) ? masked : {};
  try {
    return emitLandofileYaml(record, { blockText: true }).trimEnd();
  } catch {
    return formatConfigValueYaml(record);
  }
};
