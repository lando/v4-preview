import { decodeYamlQuotedScalar, resolveYamlPlainKey } from "../yaml/scalar-codec.ts";
import { type KeyPosition, RepeatedMappingKey } from "./parse-diagnostic.ts";
import { type YamlReferenceState, registerYamlMerge } from "./yaml-references.ts";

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

export const claimMappingKey = (
  keyPositions: Map<string, KeyPosition>,
  entry: MappingEntry,
  position: KeyPosition,
): void => {
  if (entry.isMergeKey) return;
  const first = keyPositions.get(entry.key);
  if (first === undefined) {
    keyPositions.set(entry.key, position);
    return;
  }
  throw new RepeatedMappingKey(entry.key, first, position);
};

export const assignKeyedValue = (
  references: YamlReferenceState,
  target: Record<string, unknown>,
  entry: MappingEntry,
  value: unknown,
  location: { readonly line: number; readonly column: number },
): void => {
  if (entry.isMergeKey) {
    registerYamlMerge(references, target, value, location);
    return;
  }
  // `__proto__` is an ordinary document key, so define the property instead of
  // assigning through a setter that would mutate the prototype.
  Object.defineProperty(target, entry.key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};
