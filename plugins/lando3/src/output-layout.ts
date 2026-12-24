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
  if (section === "services" && name !== undefined && key === "overrides")
    return { target: [section, name, ...rest], depth: 3 };
  if (section === "tooling" && name !== undefined && input !== undefined)
    return { target: [section, name, input, ...rest], depth: 3 };
  return { target: path, depth: 0 };
};

const lengthAt = (root: unknown, path: Lando3Path): number | undefined => {
  const value = valueAt(root, path);
  return Array.isArray(value) ? value.length : undefined;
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
    const texts = new Map<object, ReadonlyMap<string, Lando3Path[]>>();
    const claimText = (scope: Lando3Path, text: string): Lando3Path | undefined => {
      const id = idOf(scope);
      const found = texts.get(id) ?? textPaths(valueAt(output.fragment, scope), scope);
      texts.set(id, found);
      const paths = found.get(text) ?? [];
      for (let path = paths.pop(); path; path = paths.pop()) if (claim(path)) return path;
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
      let isSameItem = false;
      for (const entry of legacyLandofileLayout(content, source)) {
        const { path } = entry;
        if (droppedPath?.every((key, index) => key === path[index])) continue;
        if (dropped.has(idOf(path))) {
          droppedPath = path;
          continue;
        }
        const { target, depth } = movedPath(path, mountedService);
        const value = valueAt(source.value, path);
        const item = path.findIndex((key) => typeof key === "number");
        const isItem = item === path.length - 1 && item >= 0;
        const placed = valueAt(output.fragment, target);
        // An index only means the same item when the item is unchanged or every item was rewritten in place.
        if (isItem)
          isSameItem =
            JSON.stringify(value) === JSON.stringify(placed) ||
            lengthAt(source.value, path.slice(0, -1)) === lengthAt(output.fragment, target.slice(0, -1));
        if (placed !== undefined && (item < 0 || isSameItem) && (!isItem || claim(target))) {
          // The setting that moved has new neighbors, so only what is inside it keeps its order and spacing.
          const isMoved = depth > 0 && path.length === depth;
          add({ ...(isMoved ? withoutBlankLines(entry) : entry), path: target }, !isMoved);
          continue;
        }
        const scope = path.slice(0, 2);
        const match =
          isItem && typeof value === "string" && (scope[0] === "services" || scope[0] === "tooling")
            ? claimText(scope, value)
            : undefined;
        if (match) {
          add({ ...withoutBlankLines(entry), path: match }, false);
          continue;
        }
        const { above = [], inline, below = [] } = withoutBlankLines(entry);
        const leading = inline === undefined ? above : [...above, inline];
        let ancestor = target.slice(0, item < 0 ? -1 : item - path.length);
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
