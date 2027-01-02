import { REDACTED, type Redactor, isSecretFieldName } from "@lando/sdk/secrets";
import { Predicate } from "effect";

import { JsonProjectionError } from "../errors/command.ts";

export const JSON_PROJECTION_REASONS = {
  unknown_key: "unknown_key",
  duplicate_key: "duplicate_key",
  non_object_result: "non_object_result",
} as const;

export type JsonProjectionReason = (typeof JSON_PROJECTION_REASONS)[keyof typeof JSON_PROJECTION_REASONS];

const PATH_SEPARATOR = ".";

const isPlainObject = Predicate.isObject;

const schemaFieldKeys = (schema: unknown): readonly string[] => {
  if (schema === null || (typeof schema !== "object" && typeof schema !== "function")) {
    return [];
  }
  if ("fields" in schema && isPlainObject(schema.fields)) return Object.keys(schema.fields);
  if ("members" in schema && Array.isArray(schema.members)) return schema.members.flatMap(schemaFieldKeys);
  return [];
};

const throwJsonProjectionError = (fields: {
  readonly message: string;
  readonly keys: readonly string[];
  readonly available: readonly string[];
  readonly reason: JsonProjectionReason;
  readonly remediation: string;
}): never => {
  throw new JsonProjectionError({
    message: fields.message,
    keys: [...fields.keys],
    available: [...fields.available],
    reason: fields.reason,
    remediation: fields.remediation,
  });
};

const requirePlainObject = (encoded: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (isPlainObject(encoded)) return encoded;
  return throwJsonProjectionError({
    message: "Command result is not an object.",
    keys,
    available: [],
    reason: JSON_PROJECTION_REASONS.non_object_result,
    remediation: "Omit result keys or use a command whose result is an object.",
  });
};

const splitProjectionKey = (key: string): readonly string[] => key.split(PATH_SEPARATOR);

/** Key names an error may list, masked as output masks them. */
const availableKeys = (
  record: Record<string, unknown>,
  redactor?: Pick<Redactor, "redactString">,
): readonly string[] =>
  Object.keys(record).map((key) =>
    isSecretFieldName(key) ? REDACTED : (redactor?.redactString(key) ?? key),
  );

const throwDuplicateKey = (keys: readonly string[], available: readonly string[]): never =>
  throwJsonProjectionError({
    message: "Duplicate projection key.",
    keys,
    available,
    reason: JSON_PROJECTION_REASONS.duplicate_key,
    remediation: "Pass each result key once.",
  });

const resolvePath = (
  record: Record<string, unknown>,
  key: string,
  keys: readonly string[],
  redactor?: Pick<Redactor, "redactString">,
): { readonly segments: readonly string[]; readonly value: unknown } => {
  let current: unknown = record;
  const segments = splitProjectionKey(key);
  for (const [index, segment] of segments.entries()) {
    // Projection runs on the masked document, so a path into a masked field
    // answers with the mask at that field rather than an unknown-key or
    // shape error, and invents no structure below the mask.
    if (current === REDACTED) return { segments: segments.slice(0, index), value: REDACTED };
    if (!isPlainObject(current)) {
      return throwJsonProjectionError({
        message: `Cannot project "${key}": intermediate value is not an object.`,
        keys,
        available: [],
        reason: JSON_PROJECTION_REASONS.non_object_result,
        remediation: "Omit result keys or use a command whose result is an object.",
      });
    }
    if (!Object.hasOwn(current, segment)) {
      // Masking renames a key whose name carries a secret to the mask (or a
      // name containing it); a path naming that key, already validated
      // against the unmasked result, answers with the mask under the masked
      // name, never echoing the original.
      if (Object.keys(current).some((name) => name.includes(REDACTED)))
        return { segments: [...segments.slice(0, index), REDACTED], value: REDACTED };
      return throwJsonProjectionError({
        message: `Unknown projection key "${key}". Available keys: ${availableKeys(current, redactor).join(", ")}.`,
        keys,
        available: availableKeys(current, redactor),
        reason: JSON_PROJECTION_REASONS.unknown_key,
        remediation: "Pass a key from the command result.",
      });
    }
    current = current[segment];
  }
  return { segments, value: current };
};

const assignPath = (target: Record<string, unknown>, segments: readonly string[], value: unknown): void => {
  let current = target;
  const leaf = segments.at(-1);
  if (leaf === undefined) return;
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment];
    if (isPlainObject(existing)) {
      current = existing;
      continue;
    }
    const next: Record<string, unknown> = {};
    current[segment] = next;
    current = next;
  }
  current[leaf] = value;
};

export const listSelectableResultKeys = (schema: unknown): readonly string[] =>
  [...new Set(schemaFieldKeys(schema))].filter((key) => key !== "redactionTokens");

export const projectEncodedResult = (
  encoded: unknown,
  keys: readonly string[],
  redactor?: Pick<Redactor, "redactString">,
): Record<string, unknown> => {
  const record = requirePlainObject(encoded, keys);
  const available = availableKeys(record, redactor);
  const seen = new Set<string>();
  const projected: Record<string, unknown> = {};
  for (const key of keys) {
    if (seen.has(key)) return throwDuplicateKey(keys, available);
    seen.add(key);
    const resolved = resolvePath(record, key, keys, redactor);
    assignPath(projected, resolved.segments, resolved.value);
  }
  return projected;
};

export const applyProjectResultKeys = (
  schema: unknown,
  encoded: unknown,
  keys: readonly string[] | undefined,
  redactor?: Pick<Redactor, "redactString">,
): unknown => {
  if (keys === undefined) return encoded;
  const record = requirePlainObject(encoded, keys);
  const available = listSelectableResultKeys(schema);
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) return throwDuplicateKey(keys, available);
    seen.add(key);
    const firstSegment = splitProjectionKey(key)[0];
    if (firstSegment === undefined || !available.includes(firstSegment)) {
      return throwJsonProjectionError({
        message: "Unknown projection key.",
        keys,
        available,
        reason: JSON_PROJECTION_REASONS.unknown_key,
        remediation: "Pass a key from the command result.",
      });
    }
  }

  return projectEncodedResult(
    record,
    keys.filter((key) => key.includes(PATH_SEPARATOR) || Object.hasOwn(record, key)),
    redactor,
  );
};

/**
 * Check projected keys against the encoded (unmasked) result before masking,
 * so an unknown key fails as one even when masking would rename the field it
 * names. The walk stops below a non-object value: whether that path is a
 * shape error or answers with the mask is the masked projection's call.
 */
export const validateProjectedKeys = (
  schema: unknown,
  encoded: unknown,
  keys: readonly string[],
  redactor?: Pick<Redactor, "redactString">,
): void => {
  const record = requirePlainObject(encoded, keys);
  const selectable = listSelectableResultKeys(schema);
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) throwDuplicateKey(keys, selectable);
    seen.add(key);
    const first = splitProjectionKey(key)[0];
    if (first === undefined || !selectable.includes(first)) {
      throwJsonProjectionError({
        message: "Unknown projection key.",
        keys,
        available: selectable,
        reason: JSON_PROJECTION_REASONS.unknown_key,
        remediation: "Pass a key from the command result.",
      });
    }
  }
  for (const key of keys) {
    const segments = splitProjectionKey(key);
    const first = segments[0];
    let current: unknown = record;
    for (const segment of segments) {
      if (!isPlainObject(current)) break;
      if (!Object.hasOwn(current, segment)) {
        // A selectable top-level key the result omits is simply not projected.
        if (segment === first && segments.length === 1) break;
        throwJsonProjectionError({
          message: `Unknown projection key "${key}". Available keys: ${availableKeys(current, redactor).join(", ")}.`,
          keys,
          available: availableKeys(current, redactor),
          reason: JSON_PROJECTION_REASONS.unknown_key,
          remediation: "Pass a key from the command result.",
        });
      }
      current = current[segment];
    }
  }
};
