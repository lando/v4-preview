/**
 * Pure `--type` value parser for config write verbs. Parses a raw CLI string
 * into an encoded value per the requested type. `string` is the identity
 * default; `number`/`boolean` are strict scalar parses; `json` is
 * `JSON.parse`; `yaml` is one YAML 1.2 document through `Bun.YAML`, the parser
 * the Landofile load decoders use, so a flow value such as `[a, b]` or
 * `{kind: http, url: http://localhost:3000}` typed on the command line needs
 * no inner double quotes and writes as ordinary block YAML. Anything a YAML
 * document can hold that a config file cannot store (document markers, tags,
 * non-finite numbers) is refused instead of written.
 */

import { causeMessage } from "@lando/sdk/errors";
import { isLandofileOverride, isPlainRecord, landofileValueHooks } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";

export type ValueType = "string" | "number" | "boolean" | "json" | "yaml";

export interface ValueParseFailure {
  readonly type: ValueType;
  readonly raw: string;
  readonly message: string;
}

const fail = (type: ValueType, raw: string, message: string): Result.Result<never, ValueParseFailure> =>
  Result.fail({ type, raw, message });

// A line starting with `---` or `...` followed by whitespace or the end of the
// line is always a YAML document marker; it cannot appear inside any scalar.
// YAML treats a lone CR as a line break, and a leading byte-order mark is not
// content.
const DOCUMENT_MARKER = /^(?:---|\.\.\.)(?:[ \t]|$)/;

const hasDocumentMarker = (raw: string): boolean => {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  return text.split(/\r\n|\r|\n/).some((line) => DOCUMENT_MARKER.test(line));
};

const PRIVATE_USE_START = 0xe000;
const PRIVATE_USE_END = 0xf8ff;

/** Every string value and mapping key in a parsed document, joined so a substring test covers all of them. */
const decodedText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(decodedText).join("\0");
  if (value === null || typeof value !== "object") return "";
  return Object.entries(value)
    .map(([key, entry]) => `${key}\0${decodedText(entry)}`)
    .join("\0");
};

/**
 * A string that neither the raw text nor any decoded string or key contains, so
 * substituting it for `!` cannot collide with text, including text a YAML
 * escape produced such as `"\uE000"`.
 */
const tagSentinel = (raw: string, parsed: unknown): string => {
  const unavailable = `${raw}\0${decodedText(parsed)}`;
  const absent = (candidate: string): boolean => !unavailable.includes(candidate);
  for (let code = PRIVATE_USE_START; code <= PRIVATE_USE_END; code += 1) {
    const candidate = String.fromCodePoint(code);
    if (absent(candidate)) return candidate;
  }
  let candidate = String.fromCodePoint(PRIVATE_USE_START);
  while (!absent(candidate)) candidate += String.fromCodePoint(PRIVATE_USE_START);
  return candidate;
};

const restoreTagSentinel = (value: unknown, sentinel: string): unknown => {
  if (typeof value === "string") return value.replaceAll(sentinel, "!");
  if (Array.isArray(value)) return value.map((entry) => restoreTagSentinel(entry, sentinel));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.replaceAll(sentinel, "!"),
      restoreTagSentinel(entry, sentinel),
    ]),
  );
};

const yamlDataEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => yamlDataEqual(entry, right[index]))
    );
  if (left === null || typeof left !== "object" || right === null || typeof right !== "object") return false;
  if (Array.isArray(right)) return false;
  const entries = Object.entries(left);
  const rightRecord = right as Record<string, unknown>;
  return (
    entries.length === Object.keys(rightRecord).length &&
    entries.every(([key, entry]) => Object.hasOwn(rightRecord, key) && yamlDataEqual(entry, rightRecord[key]))
  );
};

/**
 * A `!` that YAML reads as a tag is syntax, and `Bun.YAML` drops the tag without
 * applying it, so the stored value would differ from what the author wrote. A
 * `!` that is text (inside a plain, quoted, or block scalar) changes nothing.
 * Substitute every `!` with a character `raw` cannot contain and compare: a
 * tag either breaks the parse or changes the document once the substitution is
 * mapped back, and literal text parses to the same document.
 */
const hasYamlTag = (raw: string, parsed: unknown): boolean => {
  if (!raw.includes("!")) return false;
  const sentinel = tagSentinel(raw, parsed);
  let substituted: unknown;
  try {
    substituted = Bun.YAML.parse(raw.replaceAll("!", sentinel));
  } catch (cause) {
    if (cause instanceof SyntaxError) return true;
    throw cause;
  }
  return !yamlDataEqual(parsed, restoreTagSentinel(substituted, sentinel));
};

/** Why `value` cannot be stored as config data, if it cannot. */
const nonJsonProblem = (value: unknown): string | undefined => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? undefined
      : "The value contains a number that is not finite, which a config file cannot store.";
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const problem = nonJsonProblem(entry);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value)) {
      const problem = nonJsonProblem(entry);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return `${typeof value} is not a value a config file can store.`;
};

const parseYamlDocument = (raw: string): Result.Result<unknown, ValueParseFailure> => {
  if (hasDocumentMarker(raw)) {
    return fail("yaml", raw, "A config value is one YAML document without `---` or `...` markers.");
  }
  try {
    const value: unknown = Bun.YAML.parse(raw);
    if (hasYamlTag(raw, value)) {
      return fail(
        "yaml",
        raw,
        "A config value cannot carry a YAML tag. Remove the tag, quote it inside the value, or pass `--type string` to store the text as written.",
      );
    }
    const problem = nonJsonProblem(value);
    return problem === undefined ? Result.succeed(value) : fail("yaml", raw, problem);
  } catch (cause) {
    if (cause instanceof SyntaxError) return fail("yaml", raw, "The value is not valid YAML.");
    // Bun's parser and the data walk are recursive, so deeply nested input exhausts the stack.
    if (cause instanceof RangeError)
      return fail("yaml", raw, "The value is too deeply nested to store as config data.");
    throw cause;
  }
};

/** Probe the spelling through the CLI's YAML parser, which reads more YAML than the Landofile dialect. */
export const projectYamlPermissionModes = (
  raw: string,
  value: unknown,
  edit: { readonly tree: unknown; readonly project: (marked: unknown) => unknown },
): unknown => {
  const token = /(^|[\s:[{,])(0[0-7]+)(?![0-9]|\s*:)(?=$|[\s,}\]])/gu;
  if (raw.search(token) < 0) return value;
  const marker = tagSentinel(raw, [value, edit.tree]);
  let marked: unknown;
  try {
    marked = Bun.YAML.parse(raw.replaceAll(token, `$1${marker}$2`));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof RangeError) return value;
    throw cause;
  }

  // Use the ordinary decode for everything except numeric leaves whose marker proves their spelling.
  const modes = new Map<string, { readonly spelling: string; readonly value: number }>();
  const mark = (original: unknown, probe: unknown): unknown => {
    if (typeof original === "number" && typeof probe === "string" && probe.startsWith(marker)) {
      const spelling = probe.slice(marker.length);
      if (Number(spelling) === original) {
        const key = `${marker}${modes.size}`;
        modes.set(key, { spelling, value: original });
        return key;
      }
    }
    if (Array.isArray(original) && Array.isArray(probe))
      return original.map((entry, index) => mark(entry, probe[index]));
    if (isPlainRecord(original) && isPlainRecord(probe)) {
      const fields = new Map(
        Object.entries(probe).map(([key, entry]) => [key.replaceAll(marker, ""), entry]),
      );
      return Object.fromEntries(
        Object.entries(original).map(([key, entry]) => [key, mark(entry, fields.get(key))]),
      );
    }
    return original;
  };
  const candidate = mark(value, marked);
  if (modes.size === 0) return value;
  // The definition edit expands its aliases before we decide which spellings are permission modes.
  const next = edit.project(candidate);
  if (next === undefined) return value;
  const collect = (entry: unknown, path: ValidationIssuePath): void => {
    if (typeof entry === "string") {
      const mode = modes.get(entry);
      if (mode === undefined) return;
      const octal = landofileValueHooks.plainScalar(mode.spelling, path);
      if (typeof octal === "number") modes.set(entry, { ...mode, value: octal });
    } else if (isLandofileOverride(entry)) collect(entry.value, path);
    else if (Array.isArray(entry))
      for (const [index, child] of entry.entries()) collect(child, [...path, index]);
    else if (isPlainRecord(entry))
      for (const [key, child] of Object.entries(entry)) collect(child, [...path, key]);
  };
  collect(next, []);
  const restore = (entry: unknown): unknown => {
    if (typeof entry === "string") return modes.get(entry)?.value ?? entry;
    if (Array.isArray(entry)) return entry.map(restore);
    return isPlainRecord(entry)
      ? Object.fromEntries(Object.entries(entry).map(([key, child]) => [key, restore(child)]))
      : entry;
  };
  return restore(candidate);
};

export const parseTypedValue = (
  raw: string,
  type: ValueType,
  options?: { readonly redactValue?: boolean },
): Result.Result<unknown, ValueParseFailure> => {
  // A value read from a file or stdin is never echoed back in a failure.
  const shown = options?.redactValue === true ? "The value" : `\`${raw}\``;
  switch (type) {
    case "string":
      return Result.succeed(raw);
    case "number": {
      const num = Number(raw.trim());
      if (raw.trim() === "" || !Number.isFinite(num)) {
        return fail("number", raw, `${shown} is not a finite number.`);
      }
      return Result.succeed(num);
    }
    case "boolean": {
      const t = raw.trim();
      if (t === "true") return Result.succeed(true);
      if (t === "false") return Result.succeed(false);
      return fail("boolean", raw, `${shown} is not a boolean (expected \`true\` or \`false\`).`);
    }
    case "json":
      try {
        return Result.succeed(JSON.parse(raw) as unknown);
      } catch (cause) {
        return fail(
          "json",
          raw,
          options?.redactValue === true
            ? "The value is not valid JSON."
            : `\`${raw}\` is not valid JSON: ${causeMessage(cause)}`,
        );
      }
    case "yaml":
      return parseYamlDocument(raw);
  }
};
