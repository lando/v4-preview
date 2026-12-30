import { LandofileShape } from "../schema/landofile.ts";
import type { AssignmentSyntax } from "../schema/layer-merge.ts";
import { classifyAssignmentEntry } from "./assignment-entry.ts";
import { layerMergeRuleAt } from "./layer-merge-trie.ts";
import { isLandofileOverride, isLandofileReset, override } from "./merge-directives.ts";
import type { InvalidAssignmentList, ValueOrigins, ValueWithOrigins } from "./overlay-origins.ts";
import { isPlainRecord } from "./record.ts";

type Path = readonly (string | number)[];

export const normalizeAssignmentList = <Source>(
  { value, origins }: { readonly value: readonly unknown[]; readonly origins: ValueOrigins<Source> },
  { syntax, path }: { readonly syntax: AssignmentSyntax; readonly path: Path },
): ValueWithOrigins<Source> => {
  const children = new Map<string | number, ValueOrigins<Source>>();
  const values: [string, string][] = [];
  const invalid: number[] = [];
  for (const [index, item] of value.entries()) {
    const origin = origins.children.get(index) ?? origins;
    const entry = classifyAssignmentEntry(
      item,
      syntax,
      origin.generatedPath !== undefined || origin.literalText ? "literal" : "authored",
    );
    if (entry.kind !== "assignment") {
      invalid.push(index);
      continue;
    }
    children.set(entry.name, origin);
    values.push([entry.name, entry.text]);
  }
  return {
    value: Object.fromEntries(values),
    origins: {
      ...origins,
      children,
      ...(invalid.length === 0 ? {} : { unkeyed: [{ value, origins, path, syntax, invalid }] }),
    },
  };
};

/** Project assignment names without losing diagnostic origins. Only templates read a cleared list as a map. */
export const normalizeEnvironmentSites = <Source>(
  input: ValueWithOrigins<Source>,
  onInvalid?: (list: InvalidAssignmentList<Source>) => void,
  view: "authored" | "template" = "authored",
): ValueWithOrigins<Source> => {
  const visit = (entry: ValueWithOrigins<Source>, path: Path): ValueWithOrigins<Source> => {
    const { value, origins } = entry;
    if (path.length === 1 && !["services", "tooling", "toolingDefaults", "events"].includes(String(path[0])))
      return entry;
    if (isLandofileReset(value)) return entry;
    if (isLandofileOverride(value)) {
      const payload = visit({ value: value.value, origins }, path);
      if (payload.value === value.value && payload.origins === origins) return entry;
      return { value: override(payload.value), origins: payload.origins };
    }
    if (Array.isArray(value) && (value.length > 0 || view === "template")) {
      const { rule } = layerMergeRuleAt(LandofileShape, path);
      if (rule.kind === "assignments") {
        const normalized = normalizeAssignmentList({ value, origins }, { syntax: rule.syntax, path });
        if (onInvalid !== undefined) normalized.origins.unkeyed?.forEach(onInvalid);
        return normalized;
      }
    }
    if (Array.isArray(value) || isPlainRecord(value)) {
      let changed: { value: object; children: Map<string | number, ValueOrigins<Source>> } | undefined;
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
        Reflect.defineProperty(changed.value, part, {
          value: child.value,
          writable: true,
          configurable: true,
          enumerable: true,
        });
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
