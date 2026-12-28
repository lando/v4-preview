import type { Schema } from "effect";
import { LandofileShape } from "../schema/landofile.ts";
import { assignmentOperands } from "./assignment-composition.ts";
import { resolveLayerMergeRule } from "./layer-merge-rules.ts";
import { isLandofileOverride, isLandofileReset } from "./merge-directives.ts";
import type { ValueOrigins, ValueWithOrigins } from "./overlay-origins.ts";
import { isPlainRecord } from "./record.ts";

export { type RouteFilterIdentity, routeFilterIdentity, routeFilterMatches } from "./layer-merge-rules.ts";
export { isPlainRecord } from "./record.ts";

const ABSENT = Symbol("absent");
const untracked: ValueOrigins<undefined> = { source: undefined, deleted: false, children: new Map() };

class OverlayMerge<Source> {
  constructor(
    readonly root: Schema.Top,
    readonly tracked: boolean,
  ) {}

  child(node: ValueWithOrigins<Source>, key: string | number, value: unknown): ValueWithOrigins<Source> {
    return { value, origins: (this.tracked ? node.origins.children.get(key) : undefined) ?? node.origins };
  }

  result(
    node: ValueWithOrigins<Source>,
    value: unknown,
    children?: ReadonlyMap<string | number, ValueOrigins<Source>>,
  ): ValueWithOrigins<Source> {
    return {
      value,
      origins: this.tracked
        ? { ...node.origins, deleted: value === ABSENT, children: children ?? new Map() }
        : node.origins,
    };
  }

  materialize(node: ValueWithOrigins<Source>): ValueWithOrigins<Source> {
    const value = node.value;
    if (isLandofileReset(value))
      return this.result({ ...node, origins: { ...node.origins, replaced: true } }, ABSENT);
    if (isLandofileOverride(value))
      return this.materialize({ value: value.value, origins: { ...node.origins, replaced: true } });
    if (!Array.isArray(value) && !isPlainRecord(value)) return node;
    const children = this.tracked ? new Map<string | number, ValueOrigins<Source>>() : undefined;
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      value.forEach((entry, index) => {
        const child = this.materialize(this.child(node, index, entry));
        children?.set(result.length, child.origins);
        if (child.value !== ABSENT) result.push(child.value);
      });
      return this.result(node, result, children);
    }
    const result = Object.fromEntries(
      Object.entries(value).flatMap(([key, entry]) => {
        const child = this.materialize(this.child(node, key, entry));
        children?.set(key, child.origins);
        return child.value === ABSENT ? [] : [[key, child.value]];
      }),
    );
    if (children !== undefined) {
      for (const [key, origin] of node.origins.children) {
        if (origin.deleted && !children.has(key)) children.set(key, origin);
      }
    }
    return this.result(node, result, children);
  }

  merge(
    left: ValueWithOrigins<Source>,
    right: ValueWithOrigins<Source>,
    path: readonly (string | number)[],
  ): ValueWithOrigins<Source> {
    if (isLandofileReset(right.value) || isLandofileOverride(right.value)) return this.materialize(right);
    if (right.origins.replaced)
      return right.origins.deleted ? this.result(right, ABSENT) : this.materialize(right);
    const rule = resolveLayerMergeRule(this.root, path);
    if ((Array.isArray(right.value) && right.value.length === 0) || rule.replacesRecord)
      return this.materialize(right);
    // Regrouping a later merge with an override or empty list must not revive earlier entries.
    const carryReplacement = (node: ValueWithOrigins<Source>): ValueWithOrigins<Source> =>
      this.tracked && (left.origins.replaced || (Array.isArray(left.value) && left.value.length === 0))
        ? { ...node, origins: { ...node.origins, replaced: true } }
        : node;
    if (rule.descriptor.kind === "assignments") {
      const assignment = assignmentOperands(left, right, { syntax: rule.descriptor.syntax, path });
      if (assignment?.kind === "inherit") return this.materialize(carryReplacement(assignment.node));
      if (assignment !== undefined) {
        const { lower, higher } = assignment;
        if (!this.tracked && (lower.origins.unkeyed || higher.origins.unkeyed)) {
          const malformed = [...(lower.origins.unkeyed ?? []), ...(higher.origins.unkeyed ?? [])];
          return this.materialize({ value: malformed.flatMap((list) => list.value), origins: right.origins });
        }
        return this.merge(carryReplacement(lower), higher, path);
      }
    }
    if (rule.descriptor.kind === "keyed") {
      const project = (node: ValueWithOrigins<Source>) => {
        const values = rule.entries(node.value);
        if (values === undefined) return undefined;
        if (!this.tracked) return values.map((value) => ({ value, origins: node.origins }));
        const sources = Array.isArray(node.value)
          ? node.value.flatMap((entry, index) => rule.parts(entry).map(() => this.child(node, index, entry)))
          : isPlainRecord(node.value)
            ? Object.entries(node.value).map(([key, entry]) => this.child(node, key, entry))
            : [];
        return values.map((value, index) => ({ value, origins: (sources[index] ?? node).origins }));
      };
      const base = project(left);
      const overlay = project(right);
      if (base !== undefined && overlay !== undefined) {
        const baseKeys = base.map((node) => rule.key(node.value));
        const overlayKeys = overlay.map((node) => rule.key(node.value));
        if (
          baseKeys.includes(undefined) ||
          overlayKeys.includes(undefined) ||
          (rule.requiresUniqueKeys &&
            (new Set(baseKeys).size !== baseKeys.length || new Set(overlayKeys).size !== overlayKeys.length))
        )
          return this.materialize(carryReplacement(right));
        const normalize = (
          node: ValueWithOrigins<Source>,
          side: "left" | "right",
        ): ValueWithOrigins<Source> => {
          const next = rule.normalizeEntry(node.value, side, left.value, right.value);
          return next === node.value ? node : { ...node, value: next };
        };
        const mergeEntry = (
          item: ValueWithOrigins<Source>,
          higher: ValueWithOrigins<Source>,
          index: number,
        ) => {
          if (
            rule.descriptor.kind === "keyed" &&
            rule.descriptor.onMatch === "replace-on-kind-change" &&
            isPlainRecord(item.value) &&
            isPlainRecord(higher.value) &&
            typeof item.value.kind === "string" &&
            typeof higher.value.kind === "string" &&
            item.value.kind !== higher.value.kind
          )
            return this.materialize(higher);
          const mergedItem = this.merge(
            { ...item, value: rule.matched(item.value) },
            { ...higher, value: rule.matched(higher.value) },
            [...path, index],
          );
          return normalize(mergedItem, "right");
        };
        let merged: ValueWithOrigins<Source>[] | undefined;
        if (!rule.preserveDuplicates) {
          merged = base.map((item) => normalize(item, "left"));
          for (const higher of overlay) {
            const index = merged.findIndex((item) => rule.key(item.value) === rule.key(higher.value));
            const item = merged[index];
            if (item === undefined) merged.push(this.materialize(normalize(higher, "right")));
            else merged[index] = mergeEntry(item, higher, index);
          }
        } else if (Array.isArray(left.value) && Array.isArray(right.value)) {
          const consumed = new Set<number>();
          const retained = left.value.flatMap((original, index) => {
            const originalNode = this.child(left, index, original);
            let matched = false;
            const parts = rule.parts(original).map((value) => {
              const item = { ...originalNode, value };
              const match = overlayKeys.findIndex((key, i) => key === rule.key(value) && !consumed.has(i));
              const higher = overlay[match];
              if (higher === undefined) return item;
              matched = true;
              consumed.add(match);
              return mergeEntry(item, higher, index);
            });
            return matched ? parts : [originalNode];
          });
          let offset = 0;
          const appended = right.value.flatMap((original, index) => {
            const originalNode = this.child(right, index, original);
            const parts = rule.parts(original);
            const unmatched = parts.filter((_, partIndex) => !consumed.has(offset + partIndex));
            offset += parts.length;
            return unmatched.length === parts.length
              ? [originalNode]
              : unmatched.map((value) => ({ ...originalNode, value }));
          });
          merged = [...retained, ...appended.map((node) => this.materialize(node))];
        }
        if (merged !== undefined) {
          const finalized = rule.finalize(left.value, right.value, merged);
          return this.result(
            carryReplacement(right),
            finalized.value,
            this.tracked ? new Map(finalized.children) : undefined,
          );
        }
      }
    }
    if (!isPlainRecord(left.value) || !isPlainRecord(right.value)) {
      return this.materialize(
        this.tracked &&
          (left.origins.deleted ||
            left.origins.replaced ||
            (left.value !== undefined &&
              (isPlainRecord(left.value) !== isPlainRecord(right.value) ||
                Array.isArray(left.value) !== Array.isArray(right.value))))
          ? { ...right, origins: { ...right.origins, replaced: true } }
          : right,
      );
    }
    const result: Record<string, unknown> = { ...left.value };
    const children = this.tracked ? new Map(left.origins.children) : undefined;
    for (const [key, value] of Object.entries(right.value)) {
      const previous = Object.hasOwn(left.value, key) ? left.value[key] : undefined;
      const merged = this.merge(this.child(left, key, previous), this.child(right, key, value), [
        ...path,
        key,
      ]);
      children?.set(key, merged.origins);
      if (merged.value === ABSENT) delete result[key];
      else
        Object.defineProperty(result, key, {
          value: merged.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
    for (const [key, origin] of right.origins.children) {
      if (origin.deleted && !Object.hasOwn(right.value, key)) {
        children?.set(key, origin);
        delete result[String(key)];
      }
    }
    const merged = this.result(carryReplacement(right), result, children);
    const lower = left.origins.unkeyed;
    const higher = right.origins.unkeyed;
    if (lower === undefined) return merged;
    const unkeyed = higher === undefined ? lower : [...lower, ...higher];
    return { value: result, origins: { ...merged.origins, unkeyed } };
  }
}

/**
 * A surviving malformed assignment list is for validation only. It can retain
 * stale entries, omit other contributions and lose original indexes. Use
 * mergeValuesWithOrigins for the winning names and their source diagnostics.
 */
export const mergeValues = (
  root: Schema.Top,
  left: unknown,
  right: unknown,
  path: ReadonlyArray<string | number> = [],
): unknown => {
  const merger = new OverlayMerge<undefined>(root, false);
  const result = merger.merge(
    merger.materialize({ value: left, origins: untracked }),
    { value: right, origins: untracked },
    path,
  );
  return result.value === ABSENT ? undefined : result.value;
};

/** Merge values and origins together; never infer attribution by comparing output values. */
export const mergeValuesWithOrigins = <Source>(
  root: Schema.Top,
  left: ValueWithOrigins<Source>,
  right: ValueWithOrigins<Source>,
): ValueWithOrigins<Source> => {
  const merger = new OverlayMerge<Source>(root, true);
  const result = merger.merge(merger.materialize(left), right, []);
  return result.value === ABSENT ? { ...result, value: undefined } : result;
};

/** Fold low to high. As in mergeValues, malformed lists are for validation, not effective values. */
export const mergeLandofiles = (layers: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> =>
  layers.reduce<Record<string, unknown>>((left, right) => {
    const merged = mergeValues(LandofileShape, left, right);
    return isPlainRecord(merged) ? merged : {};
  }, {});
