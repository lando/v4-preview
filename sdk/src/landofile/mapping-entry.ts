import { decodeYamlQuotedScalar, resolveYamlPlainKey } from "../yaml/scalar-codec.ts";

const QUOTED_KEY = String.raw`(?:"(?:[^"\\\u0000-\u001F]|\\.)*"|'(?:[^'\u0000-\u001F]|'')*')`;
const MAPPING_ENTRY_PATTERN = new RegExp(
  `^(${QUOTED_KEY}|<<|[A-Za-z0-9_.@/-]+(?::[A-Za-z0-9_.@/-]+)*):((?:\\s+.*|#.*)?)$`,
);
const MAPPING_ENTRY_FALLBACK_PATTERN = new RegExp(`^(${QUOTED_KEY}|<<|[A-Za-z0-9_.@/-]+):(.*)$`);

export interface RawMappingEntry {
  // Columns and comment reconstruction use the spelling, not the decoded key.
  readonly rawKey: string;
  readonly rawValue: string;
  readonly isMergeKey: boolean;
}

export interface MappingEntry extends RawMappingEntry {
  readonly key: string;
}

export const decodeMappingKey = (rawKey: string): string =>
  rawKey.startsWith('"') || rawKey.startsWith("'")
    ? decodeYamlQuotedScalar(rawKey)
    : resolveYamlPlainKey(rawKey);

export const recognizeMappingEntry = (
  text: string,
  options: { readonly compactValue?: boolean } = {},
): RawMappingEntry | undefined => {
  const match =
    text.match(MAPPING_ENTRY_PATTERN) ??
    (options.compactValue === true ? text.match(MAPPING_ENTRY_FALLBACK_PATTERN) : null);
  if (match === null) return undefined;
  const rawKey = match[1];
  const rawValue = match[2];
  if (rawKey === undefined || rawValue === undefined) return undefined;
  return {
    rawKey,
    rawValue,
    isMergeKey: rawKey === "<<",
  };
};

export const splitMappingEntry = (
  text: string,
  options: { readonly compactValue?: boolean } = {},
): MappingEntry | undefined => {
  const entry = recognizeMappingEntry(text, options);
  return entry === undefined ? undefined : { ...entry, key: decodeMappingKey(entry.rawKey) };
};
