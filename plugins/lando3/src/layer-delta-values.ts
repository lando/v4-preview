import {
  isLandofileOverride,
  isLandofileReset,
  isMergeDirective,
  isPlainRecord,
  override,
  resolveLayerMergeRule,
} from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";

// Lando 4 asks for missing tooling flags, and reads args without `order`, in declaration order,
// so that key order is meaning, not noise.
export const keepsKeyOrder = (path: ReadonlyArray<string | number>): boolean =>
  path.length === 3 && path[0] === "tooling" && (path[2] === "flags" || path[2] === "args");

export const sameKeyOrder = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index]);
};

export const equal = (left: unknown, right: unknown, path: ReadonlyArray<string | number> = []): boolean => {
  if (Object.is(left, right)) return true;
  if (isMergeDirective(left) || isMergeDirective(right))
    return (
      (isLandofileReset(left) && isLandofileReset(right)) ||
      (isLandofileOverride(left) && isLandofileOverride(right) && equal(left.value, right.value, path))
    );
  if (Array.isArray(left) && Array.isArray(right)) {
    const rule = resolveLayerMergeRule(LandofileShape, path);
    const routes = rule.descriptor.kind === "keyed" && rule.descriptor.identity === "route-match";
    // Routes rank by hostname and path, so their order in the list means nothing.
    const inAnyOrder = (items: readonly unknown[]) =>
      (rule.entries(items) ?? items).toSorted((one, other) =>
        JSON.stringify(sorted(one)).localeCompare(JSON.stringify(sorted(other))),
      );
    const a = routes ? inAnyOrder(left) : left;
    const b = routes ? inAnyOrder(right) : right;
    return a.length === b.length && a.every((value, index) => equal(value, b[index], [...path, index]));
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  if (keepsKeyOrder(path) && !sameKeyOrder(left, right)) return false;
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every(
      (key) => Object.hasOwn(right, key) && equal(left[key], right[key], [...path, key]),
    )
  );
};

/** Record keys in output order: as written where order is meaning, sorted everywhere else. */
export const orderedKeys = (
  value: Readonly<Record<string, unknown>>,
  path: ReadonlyArray<string | number>,
): ReadonlyArray<string> => (keepsKeyOrder(path) ? Object.keys(value) : Object.keys(value).sort());

export const sorted = (value: unknown, path: ReadonlyArray<string | number> = []): unknown => {
  if (isLandofileReset(value)) return value;
  if (isLandofileOverride(value)) return override(sorted(value.value, path));
  if (Array.isArray(value)) return value.map((item, index) => sorted(item, [...path, index]));
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(orderedKeys(value, path).map((key) => [key, sorted(value[key], [...path, key])]));
};

export const record = (value: unknown): Record<string, unknown> => {
  if (!isPlainRecord(value)) throw new Error("Layer delta must be a record");
  return value;
};
