import { encodeExpressionLiteral } from "@lando/sdk/expressions";
import { isPlainRecord, legacyLandofileLayout, parseLegacyLandofile } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateDocument,
  ConfigTranslateOutput,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { HOOK_KEYS } from "./build-hooks.ts";
import { type Lando3Path, lando3SourceLayerOrder, lando3TargetLayer } from "./contract.ts";
import { ANY, convertedPlaces } from "./setting-paths.ts";
import { sourceLayerForDocument } from "./source-layers.ts";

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

/** `variants`, its index, `config`, and the section. */
const SECTION_IN_VARIANT = 4;

/** What only the whole conversion knows about where settings went. */
export interface SourceMoves {
  /** Lando 3 names of services that Lando 4 calls something else, by output layer. */
  readonly renames: ReadonlyMap<ConfigTranslateOutput["targetLayer"], ReadonlyMap<string, string>>;
  /** The setting a recipe `config` key set, in the Lando 3 spelling, and how many keys of the path name it. */
  readonly configSetting: (
    path: Lando3Path,
  ) => { readonly target: Lando3Path; readonly depth: number } | undefined;
  /** The nginx services in front of each PHP service, which take its routes. */
  readonly webServers: ReadonlyMap<string, readonly string[]>;
}

const NO_MOVES: SourceMoves = { renames: new Map(), configSetting: () => undefined, webServers: new Map() };

interface OutputMoves extends Pick<SourceMoves, "configSetting"> {
  readonly names: ReadonlyMap<string, string>;
  readonly mountedService: string | undefined;
}

interface MovedSetting {
  readonly target: Lando3Path;
  /** How many leading keys name the setting that moved. */
  readonly depth: number;
  /** It only got another name, so it has the same neighbors. */
  readonly isRenamed?: boolean;
}

/** Where conversion puts a setting: the first of these that the output has. */
const movedPaths = (path: Lando3Path, moves: OutputMoves): readonly MovedSetting[] => {
  const { mountedService, names } = moves;
  const [section, name, key] = path;
  if (section === "config" && path.length > 1) {
    const setting = moves.configSetting(path);
    if (setting !== undefined)
      return movedPaths(setting.target, moves).map(({ target }) => ({ target, depth: setting.depth }));
  }
  const renamed = typeof name === "string" ? names.get(name) : undefined;
  if (renamed !== undefined && (section === "services" || section === "proxy"))
    return movedPaths([section, renamed, ...path.slice(2)], { ...moves, names: new Map() });
  const own: MovedSetting = { target: path, depth: 0 };
  // A build step is found by its text, because its list can be in two places.
  if (section === "services" && HOOK_KEYS.has(key)) return [own];
  return [
    own,
    ...convertedPlaces(path).flatMap(({ path: place, depth }): MovedSetting[] => {
      const unnamed = place.indexOf(ANY);
      if (unnamed < 0) {
        const parent = path.slice(0, depth - 1);
        const isRenamed =
          section === "services" &&
          depth > 2 &&
          place.length >= path.length &&
          parent.every((step, index) => step === place[index]);
        // Its comment goes above the whole new setting, not above the part inside it.
        return [
          isRenamed && path.length === depth
            ? { target: place.slice(0, depth), depth, isRenamed }
            : { target: place, depth },
        ];
      }
      if (section === "proxy") return [{ target: place.slice(0, unnamed), depth }];
      return mountedService === undefined
        ? []
        : [{ target: place.map((step) => (step === ANY ? mountedService : step)), depth }];
    }),
  ];
};

/** Whether a converted path is a service's list of routes, or inside it. */
const isRoutes = ([section, name, key]: Lando3Path): boolean =>
  section === "services" && name !== undefined && key === "routes";

const MAIL_LISTS: ReadonlySet<unknown> = new Set(["hogfrom", "mailFrom", "sendFrom"]);

interface RewrittenItem {
  /** Where in the output to look for the item, best first. */
  readonly scopes: readonly Lando3Path[];
  /** The texts that identify it, best first. */
  readonly texts: readonly string[];
  /** Set when the item stays in its own list: how many keys of the found path name it. */
  readonly length?: number;
}

/** The command of a `service: command` step, or the item itself. */
const itemText = (section: string | number | undefined, value: unknown): unknown => {
  if (!isPlainRecord(value)) return value;
  const values = Object.values(value);
  return values.length === 1 && (section === "events" || section === "tooling") ? values[0] : undefined;
};

/** How to find a list item that conversion rewrote. */
const rewrittenItem = (
  path: Lando3Path,
  moved: Lando3Path,
  value: unknown,
  names: OutputMoves["names"],
): RewrittenItem | undefined => {
  const section = path[0] === "config" ? moved[0] : path[0];
  const text = itemText(section, value);
  if (typeof text !== "string") return undefined;
  switch (section) {
    case "excludes":
      return { scopes: [moved.slice(0, 3)], texts: [text, text.replace(/^!?\/?/u, "")] };
    case "events":
      return { scopes: [path.slice(0, 2)], texts: [text], length: 3 };
    case "services":
    case "tooling":
      return {
        // A mail server's own list names services, which other settings do too.
        scopes: [MAIL_LISTS.has(moved[2]) ? [...moved.slice(0, 2), "mailFrom"] : moved.slice(0, 2)],
        texts: [text, encodeExpressionLiteral(text), names.get(text) ?? text],
      };
    default:
      return undefined;
  }
};

interface Address {
  readonly hostname: string;
  readonly port: number | undefined;
  readonly path: string;
}
const WEB_PORT = 80;

/** Where a route leads, in the Lando 3 spelling or the Lando 4 one. */
const addressOf = (route: unknown): Address | undefined => {
  const plainPath = (path: unknown) => String(path ?? "").replace(/\/+$/u, "");
  if (isPlainRecord(route)) {
    const { hostname, port, endpoint = port, pathname, pathPrefix = pathname } = route;
    return typeof hostname === "string"
      ? { hostname, port: endpoint === undefined ? undefined : Number(endpoint), path: plainPath(pathPrefix) }
      : undefined;
  }
  const [, hostname, port, path] = /^([^:/]+)(?::(\d+))?(\/.*)?$/u.exec(String(route)) ?? [];
  return hostname === undefined
    ? undefined
    : { hostname, port: port === undefined ? undefined : Number(port), path: plainPath(path) };
};

const isSameHost = (left: Address, right: Address): boolean =>
  left.hostname === right.hostname && left.path === right.path;
const isSamePort = (left: Address, right: Address): boolean =>
  (left.port ?? WEB_PORT) === (right.port ?? WEB_PORT);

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
  { renames, configSetting, webServers }: SourceMoves = NO_MOVES,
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
    // A setting that needs a service only a variant defines is under that variant, after the recipe's own entries.
    const variants = valueAt(output.fragment, ["variants"]);
    const bases: readonly Lando3Path[] = [
      [],
      ...(Array.isArray(variants) ? [...variants.keys()].reverse() : []).map((index) => [
        "variants",
        index,
        "config",
      ]),
    ];
    const resolve = (path: Lando3Path): Lando3Path | undefined =>
      bases.map((base) => [...base, ...path]).find((place) => valueAt(output.fragment, place) !== undefined);
    const nearest = (path: Lando3Path): Lando3Path => {
      for (let length = path.length; length > 0; length--) {
        const found = resolve(path.slice(0, length));
        if (found) return found;
      }
      return [];
    };
    const pathsByText = new Map<object, ReadonlyMap<string, Lando3Path[]>>();
    const pathsOf = (scope: Lando3Path, text: string): Lando3Path[] => {
      const id = idOf(scope);
      const found = pathsByText.get(id) ?? textPaths(valueAt(output.fragment, scope), scope);
      pathsByText.set(id, found);
      return found.get(text) ?? [];
    };
    const claimText = (scope: Lando3Path, text: string): Lando3Path | undefined => {
      const paths = pathsOf(scope, text);
      for (let path = paths.pop(); path; path = paths.pop()) if (claim(path)) return path;
      return undefined;
    };
    const placesOf = ({ scopes, texts }: RewrittenItem) =>
      scopes.flatMap((scope) =>
        bases.flatMap((base) =>
          texts.map((text) => ({ base: base.length, scope: [...base, ...scope], text })),
        ),
      );
    const claimRewritten = (item: RewrittenItem): Lando3Path | undefined => {
      for (const { base, scope, text } of placesOf(item)) {
        const found = claimText(scope, text);
        if (found) return found.slice(0, item.length === undefined ? undefined : base + item.length);
      }
      return undefined;
    };
    /** The list that the first of these items went to. */
    const listHolding = (item: RewrittenItem | undefined): Lando3Path | undefined => {
      for (const { scope, text } of item === undefined ? [] : placesOf(item)) {
        const found = pathsOf(scope, text).findLast((path) => !claimed.has(idOf(path)));
        const index = found?.findLastIndex((key) => typeof key === "number") ?? -1;
        if (index >= 0) return found?.slice(0, index);
      }
      return undefined;
    };
    const services = valueAt(output.fragment, ["services"]);
    const mountedService = isPlainRecord(services)
      ? Object.keys(services).find((name) => valueAt(services, [name, "appMount"]) !== undefined)
      : undefined;
    const moves = { names: renames.get(output.targetLayer) ?? new Map(), configSetting, mountedService };
    /** Where a list went that has no counterpart under its own name. */
    const movedList = (path: Lando3Path, moved: Lando3Path, value: unknown): Lando3Path | undefined => {
      const [first] = Array.isArray(value) ? value : [value];
      const isHook = moved[0] === "services" && moved.length === 3 && HOOK_KEYS.has(moved[2]);
      if (isRoutes(moved) && moved.length === 3)
        return (webServers.get(String(moved[1])) ?? [])
          .map((name) => resolve(["services", name, "routes"]))
          .find((place) => place !== undefined);
      if (!isHook) return undefined;
      return (
        listHolding(rewrittenItem([...path, 0], [...moved, 0], first, moves.names)) ??
        resolve([...moved.slice(0, 2), "build"])
      );
    };
    /**
     * The converted route that one of a service's `written` routes became, on that service or the nginx in
     * front of it. Conversion can write the port that a route without one reached, or leave it out.
     */
    const claimRoute = (moved: Lando3Path, route: unknown, written: unknown): Lando3Path | undefined => {
      const address = addressOf(route);
      if (address === undefined) return undefined;
      const others = (Array.isArray(written) ? written : []).flatMap((other) => addressOf(other) ?? []);
      const service = String(moved[1]);
      const places = [service, ...(webServers.get(service) ?? [])].flatMap((name) =>
        bases.flatMap((base) => {
          const list = [...base, "services", name, "routes"];
          const routes = valueAt(output.fragment, list);
          return (Array.isArray(routes) ? routes : []).flatMap((converted, index) => {
            const found = addressOf(unwrap(converted));
            return found !== undefined && isSameHost(found, address)
              ? [{ path: [...list, index], found }]
              : [];
          });
        }),
      );
      const isTheOther = (found: Address) =>
        others.some((other) => isSameHost(other, found) && isSamePort(other, found));
      const best = [
        ...places.filter(({ found }) => isSamePort(found, address)),
        ...places.filter(
          ({ found }) =>
            (found.port === undefined || (address.port ?? WEB_PORT) === WEB_PORT) &&
            !isSamePort(found, address) &&
            !isTheOther(found),
        ),
      ];
      // The same route written twice is one route, with the comments of both.
      return (best.find(({ path }) => claim(path)) ?? best[0])?.path;
    };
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
        // Recipe options go under `recipe`, which takes the place `config` had.
        if (path[0] === "config" && path.length === 1 && resolve(["recipe"])) add({ path: ["recipe"] }, true);
        if (droppedPath?.every((key, index) => key === path[index])) continue;
        const places = movedPaths(path, moves);
        const place =
          places.find(({ target }) => resolve(target) !== undefined) ??
          places.find(({ depth, target }) => depth > 0 && resolve(target.slice(0, -1)) !== undefined) ??
          places[1] ??
          places[0];
        if (place === undefined) continue;
        const { target: moved, depth, isRenamed = false } = place;
        const item = path.findIndex((key) => typeof key === "number");
        const settled = resolve(moved);
        // What a later file made of the app can drop a setting that this one still has.
        if (dropped.has(idOf(path)) && (item >= 0 || settled === undefined)) {
          droppedPath = path;
          continue;
        }
        const value = valueAt(source.value, path);
        if (item >= 0 && item === path.length - 1) {
          // An index only means the same item when the item is unchanged: conversion can merge lists.
          const same =
            settled !== undefined &&
            !isRoutes(moved) &&
            JSON.stringify(value) === JSON.stringify(valueAt(output.fragment, settled)) &&
            claim(settled)
              ? settled
              : undefined;
          if (isRoutes(moved)) {
            itemPath = claimRoute(moved, value, valueAt(source.value, path.slice(0, -1)));
            staysInList = true;
            if (itemPath === undefined) {
              // The route went, and takes its comments along.
              droppedPath = path;
              continue;
            }
          } else {
            const rewritten = same ? undefined : rewrittenItem(path, moved, value, moves.names);
            itemPath = same ?? (rewritten && claimRewritten(rewritten));
            staysInList = same !== undefined || rewritten?.length !== undefined;
          }
        }
        if (item < 0 && settled === undefined && typeof value === "string") {
          // The file of a setting can be mounted by a list item now.
          const found = places.flatMap(({ target }) => {
            const list = target.length > 3 ? resolve(target.slice(0, -1)) : undefined;
            const text =
              list && Array.isArray(valueAt(output.fragment, list)) ? pathsOf(list, value).at(-1) : undefined;
            return list === undefined || text === undefined ? [] : [text.slice(0, list.length + 1)];
          })[0];
          if (found !== undefined) {
            add({ ...withoutBlankLines(entry), path: found }, false);
            continue;
          }
        }
        const target = item < 0 ? settled : itemPath && [...itemPath, ...path.slice(item + 1)];
        if (target && valueAt(output.fragment, target) !== undefined) {
          // A setting that moved has new neighbors, so only what is inside it keeps its order and spacing.
          const keepsPlace = item < 0 ? isRenamed || depth === 0 || path.length !== depth : staysInList;
          const isSection = target[0] === "variants" && target.length <= SECTION_IN_VARIANT;
          add({ ...(keepsPlace && !isSection ? entry : withoutBlankLines(entry)), path: target }, keepsPlace);
          continue;
        }
        const { above = [], inline, below = [] } = withoutBlankLines(entry);
        const leading = inline === undefined ? above : [...above, inline];
        let ancestor =
          target === undefined
            ? (movedList(path, moved, value) ??
              nearest(item < 0 ? moved.slice(0, -1) : moved.slice(0, item - path.length)))
            : nearest(target.slice(0, -1));
        if (leading.length > 0) add({ path: ancestor, above: leading }, false);
        while (ancestor.length > 0 && !canHoldBelow(ancestor)) ancestor = ancestor.slice(0, -1);
        if (below.length > 0) add({ path: ancestor, below }, false);
      }
    }
    return { ...output, layout: layout() };
  });
};
