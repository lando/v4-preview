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

const startsWith = (path: Lando3Path, prefix: Lando3Path): boolean =>
  prefix.every((key, index) => key === path[index]);

const WIRE_WRAPPERS: ReadonlySet<unknown> = new Set(["LandofileOverride", "LandofileLiteral"]);
const unwrap = (value: unknown): unknown =>
  isPlainRecord(value) && WIRE_WRAPPERS.has(value._tag) && "value" in value ? value.value : value;

const valueAt = (root: unknown, path: Lando3Path): unknown =>
  path.reduce<unknown>((parent, key) => {
    const value = unwrap(parent);
    if (Array.isArray(value)) return typeof key === "number" ? unwrap(value[key]) : undefined;
    return isPlainRecord(value) && Object.hasOwn(value, key) ? unwrap(value[key]) : undefined;
  }, unwrap(root));

const isEmpty = (value: unknown): boolean =>
  typeof value !== "object" || value === null || Object.keys(value).length === 0;

/** Where conversion always moves a setting. */
const movedPath = (path: Lando3Path): Lando3Path => {
  if (path[0] === "config") return ["recipe", "options", ...path.slice(1)];
  if (path[0] === "services" && path[2] === "overrides") return [...path.slice(0, 2), ...path.slice(3)];
  if (path[0] === "env_file") return ["serviceDefaults", ...path];
  return path;
};

const textPaths = (value: unknown, text: string, path: Lando3Path): ReadonlyArray<Lando3Path> => {
  const inner = unwrap(value);
  if (inner === text) return [path];
  if (Array.isArray(inner)) return inner.flatMap((item, index) => textPaths(item, text, [...path, index]));
  if (!isPlainRecord(inner)) return [];
  return Object.entries(inner).flatMap(([key, item]) => textPaths(item, text, [...path, key]));
};

const withBlocks = (
  { path, inline }: LayoutEntry,
  above: ReadonlyArray<string>,
  below: ReadonlyArray<string>,
): LayoutEntry => ({
  path,
  ...(above.length === 0 ? {} : { above }),
  ...(inline === undefined ? {} : { inline }),
  ...(below.length === 0 ? {} : { below }),
});

const withoutBlankLines = (entry: LayoutEntry): LayoutEntry =>
  withBlocks(
    entry,
    (entry.above ?? []).filter((line) => line !== ""),
    (entry.below ?? []).filter((line) => line !== ""),
  );

/** One output's layout. Entries that only carry comments go before the document entry, so they place no key. */
const makePlacements = () => {
  const carried = new Map<string, LayoutEntry>();
  const authored = new Map<string, LayoutEntry>([["[]", { path: [] }]]);
  return {
    add: (entry: LayoutEntry, isAuthored: boolean): void => {
      const key = JSON.stringify(entry.path);
      const held = authored.get(key) ?? carried.get(key);
      const [inline, ...extra] = [held?.inline, entry.inline].filter((note) => note !== undefined);
      carried.delete(key);
      const merged = withBlocks(
        { path: entry.path, ...(inline === undefined ? {} : { inline }) },
        [...(held?.above ?? []), ...(entry.above ?? []), ...extra],
        [...(held?.below ?? []), ...(entry.below ?? [])],
      );
      (isAuthored || authored.has(key) ? authored : carried).set(key, merged);
    },
    layout: (): LayoutEntry[] => [...carried.values(), ...authored.values()],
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
    const { add, layout } = makePlacements();
    const claimed = new Set<string>();
    const claim = (path: Lando3Path): boolean => {
      const key = JSON.stringify(path);
      return !claimed.has(key) && claimed.add(key) !== undefined;
    };
    for (const { document } of files) {
      const content = new TextDecoder().decode(document.bytes);
      const source = Effect.runSync(
        parseLegacyLandofile({ mode: "legacy", file: String(document.sourceId), content }),
      );
      const dropped = diagnostics.filter(
        ({ kind, sourceId, keyPath }) =>
          kind === "dropped" && sourceId === document.sourceId && keyPath.length > 0,
      );
      for (const entry of legacyLandofileLayout(content, source)) {
        const { path } = entry;
        if (dropped.some(({ keyPath }) => startsWith(path, keyPath))) continue;
        const target = movedPath(path);
        const value = valueAt(source.value, path);
        const item = path.findIndex((key) => typeof key === "number");
        const isItem = item === path.length - 1 && item >= 0;
        // An index only means the same item when the item is unchanged.
        const list = target.slice(0, target.length - (path.length - item));
        const isSame =
          item < 0 ||
          JSON.stringify(valueAt(source.value, path.slice(0, item + 1))) ===
            JSON.stringify(valueAt(output.fragment, [...list, path[item] ?? 0]));
        if (valueAt(output.fragment, target) !== undefined && isSame && (!isItem || claim(target))) {
          if (target === path) add(entry, true);
          else add({ ...withoutBlankLines(entry), path: target }, false);
          continue;
        }
        const scope = path.slice(0, 2);
        const match =
          isItem && typeof value === "string" && (scope[0] === "services" || scope[0] === "tooling")
            ? textPaths(valueAt(output.fragment, scope), value, scope).find(claim)
            : undefined;
        if (match) {
          add({ ...withoutBlankLines(entry), path: match }, false);
          continue;
        }
        const { above = [], inline, below = [] } = withoutBlankLines(entry);
        const leading = inline === undefined ? above : [...above, inline];
        let ancestor = item < 0 ? target.slice(0, -1) : list;
        while (ancestor.length > 0 && valueAt(output.fragment, ancestor) === undefined)
          ancestor = ancestor.slice(0, -1);
        if (leading.length > 0) add({ path: ancestor, above: leading }, false);
        while (ancestor.length > 0 && isEmpty(valueAt(output.fragment, ancestor)))
          ancestor = ancestor.slice(0, -1);
        if (below.length > 0) add({ path: ancestor, below }, false);
      }
    }
    return { ...output, layout: layout() };
  });
};
