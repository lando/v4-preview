import { Predicate, Schema } from "effect";
import { EnvironmentAssignment } from "../schema/environment-input.ts";
import type { AssignmentSyntax } from "../schema/layer-merge.ts";
import { keyValueEntryPath } from "./key-value-entries.ts";
import { isLandofileOverride, isLandofileReset, override } from "./merge-directives.ts";
import type { ValueOrigins, ValueWithOrigins } from "./overlay-origins.ts";
import { isPlainRecord } from "./record.ts";
import { eligibleBindingPath } from "./secret-binding-sites.ts";

const isEnvironmentAssignment = Schema.is(EnvironmentAssignment);
type Path = readonly (string | number)[];

export const normalizeAssignmentList = <Source>(
  value: readonly unknown[],
  origins: ValueOrigins<Source>,
  syntax: AssignmentSyntax,
) => {
  const environment = syntax === "environment";
  const children = new Map<string | number, typeof origins>();
  const values: [string, string][] = [];
  const invalid: number[] = [];
  for (const [index, item] of value.entries()) {
    const origin = origins.children.get(index) ?? origins;
    const equal = typeof item === "string" ? item.indexOf("=") : -1;
    if (typeof item === "string" && equal < 0 && syntax === "labels") {
      children.set(item, origin);
      values.push([item, ""]);
      continue;
    }
    if (
      typeof item !== "string" ||
      (syntax === "args" && equal === 0) ||
      (environment ? !isEnvironmentAssignment(item) : equal < 0 || item.slice(0, equal) === "__proto__")
    ) {
      invalid.push(index);
      continue;
    }
    const key = item.slice(0, equal);
    children.set(key, origin);
    values.push([key, item.slice(equal + 1)]);
  }
  return {
    normalized: { value: Object.fromEntries(values), origins: { ...origins, children } },
    environment,
    invalid,
  };
};

/** Normalize each overlay before merging so list and map assignments share a key space. */
export const normalizeEnvironmentSites = <Source>(
  input: ValueWithOrigins<Source>,
  onInvalid: (list: {
    readonly value: readonly unknown[];
    readonly origins: ValueOrigins<Source>;
    readonly path: Path;
    readonly environment: boolean;
    readonly invalid: readonly number[];
  }) => void,
): ValueWithOrigins<Source> => {
  const visit = (entry: ValueWithOrigins<Source>, path: Path): ValueWithOrigins<Source> => {
    const { value, origins } = entry;
    if (path.length === 1 && !["services", "tooling", "toolingDefaults", "events"].includes(String(path[0])))
      return entry;
    if (!Predicate.isObjectOrArray(value)) return entry;
    if (isLandofileReset(value)) return entry;
    if (isLandofileOverride(value)) {
      const payload = visit({ value: value.value, origins }, path);
      if (payload.value === value.value && payload.origins === origins) return entry;
      return { value: override(payload.value), origins: payload.origins };
    }
    if (Array.isArray(value) && keyValueEntryPath([...path, 0])) {
      // An empty service list clears inherited assignments. Turning it into {} before folding would keep them.
      if (path[0] === "services" && value.length === 0) return entry;
      const { normalized, environment, invalid } = normalizeAssignmentList(
        value,
        origins,
        eligibleBindingPath([...path, 0]) ? "environment" : path[2] === "labels" ? "labels" : "args",
      );
      if (invalid.length) onInvalid({ value, origins, path, environment, invalid });
      return normalized;
    }
    if (Array.isArray(value) || isPlainRecord(value)) {
      let changed: { value: object; children: Map<string | number, typeof origins> } | undefined;
      for (const key of Object.keys(value)) {
        const part = Array.isArray(value) ? Number(key) : key;
        const item = Reflect.get(value, key);
        const origin = origins.children.get(part) ?? origins;
        const child = visit({ value: item, origins: origin }, [...path, part]);
        if (child.value === item && child.origins === origin) continue;
        changed ??= {
          value: Array.isArray(value) ? [...value] : { ...value },
          children: new Map(origins.children),
        };
        Reflect.set(changed.value, key, child.value);
        changed.children.set(part, child.origins);
      }
      return changed === undefined
        ? entry
        : { value: changed.value, origins: { ...origins, children: changed.children } };
    }
    return entry;
  };
  return visit(input, []);
};
