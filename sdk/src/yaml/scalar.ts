import { YamlEmitError } from "./error.ts";
import { isWellFormedUtf16 } from "./scalar-codec.ts";

const SAFE_PLAIN_SCALAR = /^(?!@)[A-Za-z0-9._~:/@+-]+$/u;
const INTEGER = /^[-+]?(?:[0-9]+|0o[0-7]+|0x[0-9a-f]+|0b[01]+)$/iu;
const LEGACY_RADIX = /^[-+]?0(?:b[01_]+|x[0-9a-f_]+)$/iu;
const FLOAT = /^[-+]?(?:[0-9]*\.[0-9]*|[0-9]+)(?:[eE][-+]?[0-9]+)?$/u;
// The yaml package's 1.1 resolver also accepts exponent-only tokens.
const EXPONENT = /^[-+]?[eE][-+]?[0-9]+$/u;
const SEXAGESIMAL = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/u;
const TIMESTAMP = /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:$|[Tt])/u;
const CORE_INFINITY = /^[-+]?\.(?:inf|Inf|INF)$/u;
const CORE_NAN = /^\.(?:nan|NaN|NAN)$/u;
const INDICATORS = new Set(["-", ":", "?", "---", "..."]);

// A plain YAML key is only safe when it cannot be re-resolved into a different
// node: an allowlist is used rather than a denylist so an unanticipated shape
// fails closed into quotes. Double-quoted form is the escape hatch for every
// other key.
const SAFE_PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_./-]*$/u;
const AMBIGUOUS_PLAIN_WORD = /^(?:true|false|null|yes|no|on|off|y|n)$/iu;

// YAML 1.1 readers fold NEL, LS, and PS; libyaml also rejects raw controls.
// Keep the extra escapes JSON-compatible for consumers of this scalar subset.
export const doubleQuoteYamlScalar = (value: string): string => {
  if (!isWellFormedUtf16(value))
    throw new YamlEmitError("YAML cannot represent an unpaired UTF-16 surrogate.");
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
};

export const quoteYamlScalar = (value: string): string =>
  /["\\]/u.test(value) && !/['\p{Cc}\p{Cs}\u2028\u2029\ufeff\ufffe\uffff]/u.test(value)
    ? `'${value}'`
    : doubleQuoteYamlScalar(value);

export const isYamlPlainSafe = (value: string): boolean => {
  if (!SAFE_PLAIN_SCALAR.test(value) || value === "~" || value.endsWith(":") || INDICATORS.has(value))
    return false;
  // go-yaml ignores digit separators when it attempts numeric resolution.
  const numeric = value.replaceAll("_", "");
  return (
    !AMBIGUOUS_PLAIN_WORD.test(value) &&
    !EXPONENT.test(numeric) &&
    !INTEGER.test(numeric) &&
    !LEGACY_RADIX.test(value) &&
    !FLOAT.test(numeric) &&
    !SEXAGESIMAL.test(value) &&
    !TIMESTAMP.test(value) &&
    !CORE_INFINITY.test(value) &&
    !CORE_NAN.test(value)
  );
};

export const yamlScalarText = (value: string): string =>
  isYamlPlainSafe(value) ? value : quoteYamlScalar(value);

export const YAML_IMPLICIT_KEY_LIMIT = 1024;

/**
 * Mapping key text up to the trailing colon. Indent includes any sequence marker's width.
 * Flow keys are always double-quoted, so compact JSON-style `key:value` is valid.
 * An oversized flow key is explicit and must be followed by `: `.
 */
export const yamlMappingKeyText = (key: string, indent: string, style?: "quoted" | "flow"): string => {
  const text =
    style === undefined && SAFE_PLAIN_KEY.test(key) && !AMBIGUOUS_PLAIN_WORD.test(key) && !EXPONENT.test(key)
      ? key
      : doubleQuoteYamlScalar(key);
  // Implicit keys must fit within 1024 characters after escaping.
  if (text.length <= YAML_IMPLICIT_KEY_LIMIT) return text;
  return style === "flow" ? `? ${text} ` : `? ${text}\n${indent}`;
};

/** The block scalar the Lando 4 reader reads back as exactly `value`, or undefined when it needs quotes. */
export const blockTextLines = (value: unknown): readonly [header: string, ...body: string[]] | undefined => {
  if (typeof value !== "string" || !value.includes("\n") || !isWellFormedUtf16(value)) return undefined;
  if (/^[ \t\n]|\n\n$|[^\P{Cc}\t\n]|[\u2028\u2029\ufeff\ufffe\uffff]/u.test(value)) return undefined;
  const isClipped = value.endsWith("\n");
  const body = (isClipped ? value.slice(0, -1) : value).split("\n");
  if (body.some((line) => line !== "" && line.trim() === "")) return undefined;
  return [isClipped ? "|" : "|-", ...body];
};
