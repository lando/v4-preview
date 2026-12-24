import { isPlainRecord, legacyLandofileLayout, parseLegacyLandofile } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateDocument,
  ConfigTranslateOutput,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { type Lando3Path, lando3SourceLayerOrder, lando3TargetLayer } from "./contract.ts";
import { sourceLayerForDocument } from "./detect.ts";

type LayoutEntry = NonNullable<ConfigTranslateOutput["layout"]>[number];

const WIRE_WRAPPERS: ReadonlySet<unknown> = new Set(["LandofileOverride", "LandofileLiteral"]);
const unwrap = (value: unknown): unknown =>
  isPlainRecord(value) && WIRE_WRAPPERS.has(value._tag) && "value" in value ? value.value : value;

const valueAt = (root: unknown, path: Lando3Path): unknown =>
  path.reduce<unknown>((parent, key) => {
    const value = unwrap(parent);
    if (Array.isArray(value)) return typeof key === "number" ? unwrap(value[key]) : undefined;
    return isPlainRecord(value) && Object.hasOwn(value, key) ? unwrap(value[key]) : undefined;
  }, unwrap(root));

const TOOLING_INPUTS: ReadonlyMap<unknown, string> = new Map([
  ["options", "flags"],
  ["positionals", "args"],
]);

/** Where conversion always moves a setting, and how many leading keys name the setting that moved. */
const movedPath = (
  path: Lando3Path,
  mountedService: string | undefined,
): { readonly target: Lando3Path; readonly depth: number } => {
  const [section, name, key, ...rest] = path;
  const input = TOOLING_INPUTS.get(key);
  if (section === "config") return { target: ["recipe", "options", ...path.slice(1)], depth: 1 };
  if (section === "env_file") return { target: ["serviceDefaults", ...path], depth: 1 };
  if (section === "excludes" && mountedService !== undefined)
    return { target: ["services", mountedService, "appMount", ...path], depth: 1 };
  if (section === "proxy")
    return {
      target: name === undefined ? ["services"] : ["services", name, "routes", ...path.slice(2)],
      depth: Math.min(path.length, 2),
    };
  if (section === "services" && name !== undefined && (key === "overrides" || key === "services"))
    return { target: [section, name, ...rest], depth: 3 };
  if (section === "tooling" && name !== undefined && input !== undefined)
    return { target: [section, name, input, ...rest], depth: 3 };
  return { target: path, depth: 0 };
};

interface RewrittenItem {
  /** Where in the output to look for the item. */
  readonly scope: Lando3Path;
  /** The texts that identify it, best first. */
  readonly texts: readonly string[];
  /** Set when the item stays in its own list: how many keys of the found path name it. */
  readonly length?: number;
}

/** The host of a route, the command of a `service: command` step, or the item itself. */
const itemText = (section: string | number | undefined, value: unknown): unknown => {
  if (!isPlainRecord(value)) return value;
  if (section === "proxy") return value.hostname;
  const values = Object.values(value);
  return values.length === 1 && (section === "events" || section === "tooling") ? values[0] : undefined;
};

/** How to find a list item that conversion rewrote. */
const rewrittenItem = (path: Lando3Path, moved: Lando3Path, value: unknown): RewrittenItem | undefined => {
  const text = itemText(path[0], value);
  if (typeof text !== "string") return undefined;
  switch (path[0]) {
    case "proxy":
      return { scope: moved.slice(0, 3), texts: [text.replace(/[:/].*$/su, "")], length: 4 };
    case "excludes":
      return { scope: moved.slice(0, 3), texts: [text, text.replace(/^!?\/?/u, "")] };
    case "events":
      return { scope: path.slice(0, 2), texts: [text], length: 3 };
    case "services":
    case "tooling":
      return { scope: path.slice(0, 2), texts: [text] };
    default:
      return undefined;
  }
};

/** One object per distinct path, so comparing paths never joins their keys. */
const makePathIds = () => {
  interface PathId {
    readonly children: Map<string | number, PathId>;
  }
  const root: PathId = { children: new Map() };
  return (path: Lando3Path): object =>
    path.reduce((parent, key) => {
      const id = parent.children.get(key) ?? { children: new Map() };
      parent.children.set(key, id);
      return id;
    }, root);
};

/** Where each text of a value is, last place first. */
const textPaths = (root: unknown, rootPath: Lando3Path): ReadonlyMap<string, Lando3Path[]> => {
  const found = new Map<string, Lando3Path[]>();
  const visit = (value: unknown, path: Lando3Path): void => {
    const inner = unwrap(value);
    if (typeof inner === "string") {
      const paths = found.get(inner);
      if (paths) paths.push(path);
      else found.set(inner, [path]);
    } else if (Array.isArray(inner))
      for (const [index, item] of inner.entries()) visit(item, [...path, index]);
    else if (isPlainRecord(inner))
      for (const [key, item] of Object.entries(inner)) visit(item, [...path, key]);
  };
  visit(root, rootPath);
  for (const paths of found.values()) paths.reverse();
  return found;
};

const withoutBlankLines = ({ above = [], below = [], ...entry }: LayoutEntry): LayoutEntry => ({
  ...entry,
  above: above.filter((line) => line !== ""),
  below: below.filter((line) => line !== ""),
});

/** One output's layout. Entries that only carry comments go before the document entry, so they place no key. */
const makePlacements = (idOf: (path: Lando3Path) => object) => {
  interface Placement {
    readonly path: Lando3Path;
    readonly above: string[];
    inline?: string;
    readonly below: string[];
  }
  const carried = new Map<object, Placement>();
  const authored = new Map<object, Placement>([[idOf([]), { path: [], above: [], below: [] }]]);
  return {
    add: ({ path, above = [], inline, below = [] }: LayoutEntry, isAuthored: boolean): void => {
      const id = idOf(path);
      const held = authored.get(id) ?? carried.get(id) ?? { path, above: [], below: [] };
      for (const line of above) held.above.push(line);
      for (const line of below) held.below.push(line);
      if (inline !== undefined && held.inline !== undefined) held.above.push(inline);
      else if (inline !== undefined) held.inline = inline;
      carried.delete(id);
      (isAuthored || authored.has(id) ? authored : carried).set(id, held);
    },
    layout: (): LayoutEntry[] =>
      [...carried.values(), ...authored.values()].map(({ path, above, inline, below }) => ({
        path,
        ...(above.length === 0 ? {} : { above }),
        ...(inline === undefined ? {} : { inline }),
        ...(below.length === 0 ? {} : { below }),
      })),
  };
};

/** Carry each source file's comments, blank lines and key order to the output of its target layer. */
export const withSourceLayouts = (
  outputs: ReadonlyArray<ConfigTranslateOutput>,
  documents: ReadonlyArray<ConfigTranslateDocument>,
  diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>,
): ReadonlyArray<ConfigTranslateOutput> => {
  const sources = documents
    .map((document) => ({ document, layer: sourceLayerForDocument(document) }))
    .sort((left, right) => lando3SourceLayerOrder(left.layer) - lando3SourceLayerOrder(right.layer));
  return outputs.map((output) => {
    const files = sources.filter(({ layer }) => lando3TargetLayer(layer) === output.targetLayer);
    if (files.length === 0) return output;
    const idOf = makePathIds();
    const { add, layout } = makePlacements(idOf);
    const claimed = new Set<object>();
    const claim = (path: Lando3Path): boolean => {
      const id = idOf(path);
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    };
    const pathsByText = new Map<object, ReadonlyMap<string, Lando3Path[]>>();
    const claimText = (scope: Lando3Path, text: string): Lando3Path | undefined => {
      const id = idOf(scope);
      const found = pathsByText.get(id) ?? textPaths(valueAt(output.fragment, scope), scope);
      pathsByText.set(id, found);
      const paths = found.get(text) ?? [];
      for (let path = paths.pop(); path; path = paths.pop()) if (claim(path)) return path;
      return undefined;
    };
    const claimRewritten = ({ scope, texts, length }: RewrittenItem): Lando3Path | undefined => {
      for (const text of texts) {
        const found = claimText(scope, text);
        if (found) return found.slice(0, length);
      }
      return undefined;
    };
    const services = valueAt(output.fragment, ["services"]);
    const mountedService = isPlainRecord(services)
      ? Object.keys(services).find((name) => valueAt(services, [name, "appMount"]) !== undefined)
      : undefined;
    const filled = new Map<unknown, boolean>();
    const canHoldBelow = (path: Lando3Path): boolean => {
      const value = valueAt(output.fragment, path);
      const isFilled =
        filled.get(value) ?? (typeof value === "object" && value !== null && Object.keys(value).length > 0);
      filled.set(value, isFilled);
      return isFilled;
    };
    for (const { document } of files) {
      const content = new TextDecoder().decode(document.bytes);
      const source = Effect.runSync(
        parseLegacyLandofile({ mode: "legacy", file: String(document.sourceId), content }),
      );
      const dropped = new Set(
        diagnostics
          .filter(
            ({ kind, sourceId, keyPath }) =>
              kind === "dropped" && sourceId === document.sourceId && keyPath.length > 0,
          )
          .map(({ keyPath }) => idOf(keyPath)),
      );
      // A setting comes directly before everything inside it, so what holds for it is decided once.
      let droppedPath: Lando3Path | undefined;
      let itemPath: Lando3Path | undefined;
      let staysInList = false;
      for (const entry of legacyLandofileLayout(content, source)) {
        const { path } = entry;
        if (droppedPath?.every((key, index) => key === path[index])) continue;
        if (dropped.has(idOf(path))) {
          droppedPath = path;
          continue;
        }
        const { target: moved, depth } = movedPath(path, mountedService);
        const item = path.findIndex((key) => typeof key === "number");
        if (item >= 0 && item === path.length - 1) {
          // An index only means the same item when the item is unchanged: conversion can merge lists.
          const value = valueAt(source.value, path);
          const isSame =
            JSON.stringify(value) === JSON.stringify(valueAt(output.fragment, moved)) && claim(moved);
          const rewritten = isSame ? undefined : rewrittenItem(path, moved, value);
          itemPath = isSame ? moved : rewritten && claimRewritten(rewritten);
          staysInList = isSame || rewritten?.length !== undefined;
        }
        const target = item < 0 ? moved : itemPath && [...itemPath, ...path.slice(item + 1)];
        if (target && valueAt(output.fragment, target) !== undefined) {
          // A setting that moved has new neighbors, so only what is inside it keeps its order and spacing.
          const keepsPlace = item < 0 ? depth === 0 || path.length !== depth : staysInList;
          add({ ...(keepsPlace ? entry : withoutBlankLines(entry)), path: target }, keepsPlace);
          continue;
        }
        const { above = [], inline, below = [] } = withoutBlankLines(entry);
        const leading = inline === undefined ? above : [...above, inline];
        let ancestor = target?.slice(0, -1) ?? moved.slice(0, item - path.length);
        while (ancestor.length > 0 && valueAt(output.fragment, ancestor) === undefined)
          ancestor = ancestor.slice(0, -1);
        if (leading.length > 0) add({ path: ancestor, above: leading }, false);
        while (ancestor.length > 0 && !canHoldBelow(ancestor)) ancestor = ancestor.slice(0, -1);
        if (below.length > 0) add({ path: ancestor, below }, false);
      }
    }
    return { ...output, layout: layout() };
  });
};
