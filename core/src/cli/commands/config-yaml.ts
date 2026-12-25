import { createStandaloneRedactor } from "@lando/redaction/service";
import {
  type StructuralRedactionNode,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { isPlainRecord } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Result, Schema } from "effect";
import type { RenderContext } from "../renderer-boundary";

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

type PanelRedact = NonNullable<RenderContext["redact"]>;

/** The render boundary's redactor. A host that renders without one still gets pattern masking. */
export const panelRedactor = (ctx: RenderContext | undefined): PanelRedact =>
  ctx?.redact ?? createStandaloneRedactor("secrets").redactString;

/**
 * YAML text for a panel. Each value is masked as complete text first: a panel's code block is scanned again as
 * one text, where a quote one value leaves open would pair with a quote in the next value and expose what follows.
 */
const panelYaml = (value: unknown, policy: StructuralRedactionNode, redact: PanelRedact): string => {
  const masked = redactValueWithPolicy({ redactString: redact }, policy, pruneConfigValue(value));
  try {
    return emitYamlDocument(masked, { blockText: true }).slice(0, -1);
  } catch {
    return jsonFallback(masked);
  }
};

/** Format any decoded config/layer value as panel YAML with safe JSON/string fallback. */
export const formatConfigValueYaml = (value: unknown, schema: Schema.Top, redact: PanelRedact): string =>
  panelYaml(value, structuralRedaction(schema, "type"), redact);

/** Format a resolved Landofile as panel YAML. An empty Landofile has no text. */
export const formatResolvedLandofileYaml = (landofile: LandofileShape, redact: PanelRedact): string => {
  const encoded = Schema.encodeUnknownResult(LandofileShape)(landofile);
  const model = Result.isSuccess(encoded) ? encoded.success : landofile;
  return Object.keys(model).length === 0 ? "" : panelYaml(model, structuralRedaction(LandofileShape), redact);
};
