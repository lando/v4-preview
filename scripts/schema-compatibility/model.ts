import { INTERNAL_PERSISTED_STORES, type InternalPersistedStoreId } from "./internal-stores.ts";

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonObject | ReadonlyArray<JsonValue>;
export type JsonObject = { readonly [key: string]: JsonValue };
export type JsonSchema = JsonObject;

export type SchemaPolarity = "input" | "output" | "strict";
export type CompatibilityVerdict = "compatible" | "breaking" | "unknown";

export interface CompatibilityFinding {
  readonly verdict: CompatibilityVerdict;
  readonly changeKind: string;
  readonly path: string;
  readonly message: string;
  /** Digest of the change kind plus the normalized before/after values the finding judged. */
  readonly fingerprint: string;
  readonly accepted: boolean;
  readonly justification?: string;
  readonly persistedWidening?: "version-only" | "review";
}

export type PublishedPersistedStoreId = "applied-state" | "tunnel-registry";
export type PersistedStoreId = PublishedPersistedStoreId | InternalPersistedStoreId;

export const isPersistedStoreId = (value: unknown): value is PersistedStoreId =>
  value === "applied-state" ||
  value === "tunnel-registry" ||
  INTERNAL_PERSISTED_STORES.some(({ id }) => id === value);

export interface PersistedStateRef {
  readonly store: PersistedStoreId;
  readonly version: number;
}

export interface CompatibilityLocation {
  readonly surface: string;
  readonly path: string;
}

/** One change an exception file names, at the listed surface paths. */
export interface CompatibilityChange {
  readonly fingerprint: string;
  readonly changeKind: string;
  readonly locations: ReadonlyArray<CompatibilityLocation>;
  readonly persistedState?: PersistedStateRef | ReadonlyArray<PersistedStateRef>;
}

/** One reviewed change, accepted only at the listed surface paths. */
export interface CompatibilityException extends CompatibilityChange {
  readonly justification: string;
  /**
   * Every location the reviewed change names, when `locations` holds only the
   * ones still able to accept. Persisted-store coverage reads this list.
   */
  readonly coverage?: ReadonlyArray<CompatibilityLocation>;
}

export interface SurfaceCompatibilityFinding extends CompatibilityFinding {
  readonly surface: string;
}

/** Whether a failing finding awaits an exception; a version-only widening awaits a store bump instead. */
export const needsException = (finding: CompatibilityFinding): boolean =>
  !finding.accepted && finding.verdict !== "compatible" && finding.persistedWidening !== "version-only";

export const isJsonObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const childPath = (path: string, key: string): string =>
  /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;

export const jsonEquals = (left: JsonValue | undefined, right: JsonValue | undefined): boolean => {
  if (left === right) return true;
  if (left === undefined || right === undefined || typeof left !== typeof right) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => jsonEquals(value, right[index]));
  }
  if (isJsonObject(left)) {
    if (!isJsonObject(right)) return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key, index) => key === rightKeys[index] && jsonEquals(left[key], right[key]))
    );
  }
  return false;
};

const encodeJsonValueKey = (value: JsonObject | readonly JsonValue[], keys?: WeakMap<object, string>) => {
  const cached = keys?.get(value);
  if (cached !== undefined) return cached;
  // Join once so a nested schema isn't serialized into a new string at every ancestor.
  const parts: string[] = [];
  const quoted = new Map<string, string>();
  const quote = (text: string): string => {
    const cached = quoted.get(text);
    if (cached !== undefined) return cached;
    const encoded = JSON.stringify(text);
    quoted.set(text, encoded);
    return encoded;
  };
  const append = (node: JsonValue, nested = true): void => {
    const key = nested && typeof node === "object" && node !== null ? keys?.get(node) : undefined;
    if (key !== undefined) {
      parts.push(key);
    } else if (Array.isArray(node)) {
      parts.push("[");
      for (let index = 0; index < node.length; index++) {
        if (index > 0) parts.push(",");
        if (index in node) append(node[index]);
      }
      parts.push("]");
    } else if (isJsonObject(node)) {
      parts.push("{");
      let separator = "";
      for (const key of Object.keys(node).sort()) {
        parts.push(separator, quote(key), ":");
        append(node[key] ?? null);
        separator = ",";
      }
      parts.push("}");
    } else {
      parts.push(typeof node === "string" ? quote(node) : JSON.stringify(node));
    }
  };
  append(value, false);
  const encoded = parts.join("");
  keys?.set(value, encoded);
  return encoded;
};

export const jsonValueKey = (value: JsonValue): string =>
  Array.isArray(value) || isJsonObject(value) ? encodeJsonValueKey(value) : JSON.stringify(value);

/** Reuse keys for immutable branches within one schema operation. */
export const memoizedJsonValueKey = (): typeof jsonValueKey => {
  const keys = new WeakMap<object, string>();
  return (value) =>
    Array.isArray(value) || isJsonObject(value) ? encodeJsonValueKey(value, keys) : JSON.stringify(value);
};

export const stringArray = (value: JsonValue | undefined): ReadonlyArray<string> | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
