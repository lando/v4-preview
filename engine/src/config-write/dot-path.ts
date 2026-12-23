import { isLandofileOverride } from "@lando/sdk/landofile";
import { type ConfigSelectorSegment, type ValidationIssuePath, parseConfigSelector } from "@lando/sdk/schema";
import { Predicate } from "effect";

/** A list entry a `[field=value]` segment selected; `position` is where its index sits in the path. */
export interface SelectedEntry {
  readonly position: number;
  readonly field: string;
  readonly value: string;
}

interface EntryLookup {
  readonly list: ValidationIssuePath;
  readonly field: string;
  readonly value: string;
}

/**
 * A selector read against one document. `Unmatched` means no entry of the list has that field value,
 * including when there is no list there; `Ambiguous` means several do, and `indexes` names them.
 */
export type SelectorResolution =
  | {
      readonly _tag: "Resolved";
      readonly path: ValidationIssuePath;
      readonly selected: readonly SelectedEntry[];
    }
  | { readonly _tag: "Malformed" }
  | ({ readonly _tag: "Unmatched" } & EntryLookup)
  | ({ readonly _tag: "Ambiguous"; readonly indexes: readonly number[] } & EntryLookup);

/**
 * Resolve a selector against the document it addresses. A bare canonical integer segment (`list.0`)
 * indexes an array it reaches, as it always has; on a map it stays a key. `[0]` always indexes and
 * `["0"]` never does. `[+]` is the index one past the end of the list it meets, so a read finds
 * nothing there and a write appends. `[field=value]` is the index of the one list entry that is a map
 * whose own `field` is that exact string; numbers, booleans, and null never match.
 */
export const resolveSelector = (root: unknown, selector: string): SelectorResolution => {
  const parsed = selector === "" ? undefined : parseConfigSelector(selector);
  if (parsed === undefined) return { _tag: "Malformed" };
  const path: Array<string | number> = [];
  const selected: SelectedEntry[] = [];
  let cursor = root;
  for (const segment of parsed) {
    if (isLandofileOverride(cursor)) cursor = cursor.value;
    let resolved: string | number;
    if (segment._tag === "Match") {
      const indexes = matchingEntries(cursor, segment.field, segment.value);
      const [index] = indexes;
      const lookup = { list: path.slice(), field: segment.field, value: segment.value };
      if (index === undefined) return { _tag: "Unmatched", ...lookup };
      if (indexes.length > 1) return { _tag: "Ambiguous", ...lookup, indexes };
      selected.push({ position: path.length, field: segment.field, value: segment.value });
      resolved = index;
    } else resolved = resolvedSegment(cursor, segment);
    path.push(resolved);
    cursor = childAt(cursor, resolved);
  }
  return { _tag: "Resolved", path, selected };
};

export const entryHasField = (entry: unknown, field: string, value: string): boolean =>
  Predicate.isObject(entry) && !Array.isArray(entry) && Object.hasOwn(entry, field) && entry[field] === value;

const matchingEntries = (container: unknown, field: string, value: string): readonly number[] =>
  Array.isArray(container)
    ? container.flatMap((entry, index) => (entryHasField(entry, field, value) ? [index] : []))
    : [];

const resolvedSegment = (
  container: unknown,
  segment: Exclude<ConfigSelectorSegment, { readonly _tag: "Match" }>,
): string | number => {
  switch (segment._tag) {
    case "Key":
      return Array.isArray(container) &&
        segment.bare &&
        /^(0|[1-9]\d*)$/u.test(segment.key) &&
        Number.isSafeInteger(Number(segment.key))
        ? Number(segment.key)
        : segment.key;
    case "Index":
      return segment.index;
    case "Append":
      return Array.isArray(container) ? container.length : 0;
    default:
      return segment satisfies never;
  }
};

const childAt = (container: unknown, segment: string | number): unknown => {
  if (isLandofileOverride(container)) return childAt(container.value, segment);
  if (Array.isArray(container)) return typeof segment === "number" ? container[segment] : undefined;
  return typeof segment === "string" && Predicate.isObject(container) && Object.hasOwn(container, segment)
    ? container[segment]
    : undefined;
};

/** What an existing value is when a segment of the other kind meets it; `null` and absent values take either. */
export type SegmentMismatch =
  | { readonly position: number; readonly met: "list" | "map" }
  | {
      readonly position: number;
      readonly met: "scalar";
      readonly scalar: string;
      readonly by: "key" | "index";
    };

/**
 * The first position where a segment meets an existing value it cannot address: a key on a list,
 * an index on a map, or either kind of segment on a scalar.
 */
export const segmentMismatch = (root: unknown, path: ValidationIssuePath): SegmentMismatch | undefined => {
  let cursor = root;
  for (const [position, segment] of path.entries()) {
    if (Array.isArray(cursor)) {
      if (typeof segment === "string") return { position, met: "list" };
    } else if (Predicate.isObject(cursor)) {
      if (typeof segment === "number") return { position, met: "map" };
    } else if (cursor !== undefined && cursor !== null) {
      return {
        position,
        met: "scalar",
        scalar: typeof cursor,
        by: typeof segment === "string" ? "key" : "index",
      };
    }
    cursor = childAt(cursor, segment);
  }
  return undefined;
};

const selectorPath = (
  root: unknown,
  selector: string | ValidationIssuePath,
): ValidationIssuePath | undefined => {
  if (typeof selector !== "string") return selector;
  const resolution = resolveSelector(root, selector);
  return resolution._tag === "Resolved" ? resolution.path : undefined;
};

/** The value at a selector, or `undefined` when nothing is there, including an unmatched or ambiguous entry. */
export const getAtPath = (root: unknown, selector: string | ValidationIssuePath): unknown =>
  selectorPath(root, selector)?.reduce<unknown>(childAt, root);

export const setAtPath = (root: unknown, selector: string | ValidationIssuePath, value: unknown): unknown => {
  const path = selectorPath(root, selector);
  if (path === undefined) return root;
  const set = (container: unknown, cursor: number): unknown => {
    const segment = path[cursor];
    if (segment === undefined) return value;
    if (typeof segment === "number") {
      const copy: unknown[] = Array.isArray(container) ? [...container] : [];
      copy[segment] = set(copy[segment], cursor + 1);
      return copy;
    }
    const record = Predicate.isObject(container) && !Array.isArray(container) ? container : {};
    const child = Object.hasOwn(record, segment) ? record[segment] : undefined;
    return { ...record, [segment]: set(child, cursor + 1) };
  };
  return set(root, 0);
};

export const unsetAtPath = (
  root: unknown,
  selector: string | ValidationIssuePath,
): { readonly next: unknown; readonly changed: boolean } => {
  const path = selectorPath(root, selector);
  if (path === undefined) return { next: root, changed: false };
  const unset = (container: unknown, cursor: number): ReturnType<typeof unsetAtPath> => {
    const segment = path[cursor];
    const last = cursor === path.length - 1;
    if (typeof segment === "number" && Array.isArray(container) && segment < container.length) {
      const copy: unknown[] = [...container];
      if (last) copy.splice(segment, 1);
      else {
        const child = unset(copy[segment], cursor + 1);
        if (!child.changed) return { next: container, changed: false };
        copy[segment] = child.next;
      }
      return { next: copy, changed: true };
    }
    if (
      typeof segment === "string" &&
      Predicate.isObject(container) &&
      !Array.isArray(container) &&
      Object.hasOwn(container, segment)
    ) {
      if (last) {
        const copy = { ...container };
        delete copy[segment];
        return { next: copy, changed: true };
      }
      const child = unset(container[segment], cursor + 1);
      if (!child.changed) return { next: container, changed: false };
      return { next: { ...container, [segment]: child.next }, changed: true };
    }
    return { next: container, changed: false };
  };
  return unset(root, 0);
};

const listLength = (value: unknown): number | undefined =>
  Array.isArray(value) ? value.length : value === null || value === undefined ? 0 : undefined;

/**
 * The list a set at `path` appends to: the first index equal to the length of the existing list it
 * meets. A set that only addresses existing entries, or creates the list, has none.
 */
export const appendedListPath = (
  root: unknown,
  path: ValidationIssuePath,
): ValidationIssuePath | undefined => {
  let cursor = root;
  for (const [position, segment] of path.entries()) {
    if (typeof segment === "number" && Array.isArray(cursor) && segment === cursor.length)
      return path.slice(0, position);
    cursor = childAt(cursor, segment);
  }
  return undefined;
};

/** The first index past the end of the list it meets; a missing list has no entries. A set there would leave a gap. */
export const indexPastEnd = (
  root: unknown,
  path: ValidationIssuePath,
): { readonly position: number; readonly length: number } | undefined => {
  let cursor = root;
  for (const [position, segment] of path.entries()) {
    const length = listLength(cursor);
    if (typeof segment === "number" && length !== undefined && segment > length) return { position, length };
    cursor = childAt(cursor, segment);
  }
  return undefined;
};
