import type { ConfigLayer } from "./config-sources.ts";
import { ROOT_ENV_VARIABLES, rejectedEnvSettingAffects } from "./overlay.ts";

export const configRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ConfigOrigin {
  readonly layer: ConfigLayer;
  readonly path: readonly (string | number)[];
}

export interface MergedConfigSources {
  readonly tree: Record<string, unknown>;
  readonly originAt: (path: readonly (string | number)[]) => ConfigOrigin;
}

export type ColdSetting =
  | { readonly _tag: "known"; readonly value: unknown; readonly layer: ConfigLayer }
  | { readonly _tag: "absent" }
  | { readonly _tag: "ambiguous"; readonly variables: readonly string[] }
  | { readonly _tag: "unreadable"; readonly file: string };

const wholeValue = (path: readonly string[]): boolean =>
  path.length === 2 && path[0] === "serviceDefaults" && (path[1] === "environment" || path[1] === "labels");

/** An acquisition shares one merge; each reader decides how to handle uncertainty and invalid values. */
export const coldSettings = (layers: readonly ConfigLayer[]): ((path: readonly string[]) => ColdSetting) => {
  const merged = mergeGlobalConfigSources(layers);
  const precedence = [...layers].reverse();
  const discoveryRootFixed = layers.some((layer) => layer.layer === "default");
  return (path: readonly string[]): ColdSetting => {
    let value: unknown = merged.tree;
    for (const segment of path) {
      if (!configRecord(value) || !Object.hasOwn(value, segment)) {
        value = undefined;
        break;
      }
      value = value[segment];
    }
    const resolved: ColdSetting =
      value === undefined ? { _tag: "absent" } : { _tag: "known", value, layer: merged.originAt(path).layer };
    for (const layer of precedence) {
      if (layer.layer === "env") {
        const conflicts = layer.rejected.filter((setting) => rejectedEnvSettingAffects(setting, path));
        if (conflicts.length > 0)
          return {
            _tag: "ambiguous",
            variables: [
              ...new Set(
                conflicts.flatMap(({ variable, related }) => [
                  variable,
                  ...(related ?? []).map((entry) => entry.variable),
                ]),
              ),
            ],
          };
      }
      if (path[0] === "userConfRoot" && "file" in layer && discoveryRootFixed) continue;
      if ("error" in layer && layer.error !== undefined) return { _tag: "unreadable", file: layer.file };
      if ("discoveryError" in layer && layer.discoveryError !== undefined)
        return { _tag: "unreadable", file: "config.yml" };
      let entry: unknown = layer.tree;
      for (const [index, segment] of path.entries()) {
        if (!configRecord(entry) || !Object.hasOwn(entry, segment)) break;
        entry = entry[segment];
        if (index === 0 && entry === "" && Object.hasOwn(ROOT_ENV_VARIABLES, segment) && discoveryRootFixed)
          break;
        if (!configRecord(entry) || wholeValue(path.slice(0, index + 1))) return resolved;
      }
    }
    return resolved;
  };
};

/** Segment-array keys preserve literal dots. Replacement clears all old descendants. */
export const mergeGlobalConfigSources = (layers: readonly ConfigLayer[]): MergedConfigSources => {
  const origins = new Map<string, ConfigOrigin>();
  const discoveryRootFixed = layers.some((layer) => layer.layer === "default");
  let tree: Record<string, unknown> = {};
  const fold = (
    base: Record<string, unknown>,
    value: Record<string, unknown>,
    origin: ConfigOrigin,
  ): Record<string, unknown> => {
    const result = { ...base };
    origins.set(JSON.stringify(origin.path), origin);
    for (const [key, entry] of Object.entries(value)) {
      if (
        discoveryRootFixed &&
        origin.path.length === 0 &&
        Object.hasOwn(ROOT_ENV_VARIABLES, key) &&
        entry === ""
      )
        continue;
      if (
        discoveryRootFixed &&
        origin.path.length === 0 &&
        key === "userConfRoot" &&
        (origin.layer.layer === "config-file" || origin.layer.layer === "config-drop-in")
      )
        continue;
      const path = [...origin.path, key];
      const previous = result[key];
      const whole = wholeValue(path.map(String));
      if (!whole && configRecord(previous) && configRecord(entry)) {
        result[key] = fold(previous, entry, { layer: origin.layer, path });
      } else {
        for (const [id, old] of origins) {
          if (path.every((segment, index) => old.path[index] === segment)) origins.delete(id);
        }
        const capture = (input: unknown, at: readonly (string | number)[]): void => {
          origins.set(JSON.stringify(at), { layer: origin.layer, path: at });
          if (configRecord(input)) for (const [child, v] of Object.entries(input)) capture(v, [...at, child]);
          else if (Array.isArray(input))
            input.forEach((v, index) => {
              capture(v, [...at, index]);
            });
        };
        capture(entry, path);
        result[key] = entry;
      }
    }
    return result;
  };
  for (const layer of layers) tree = fold(tree, layer.tree, { layer, path: [] });
  return {
    tree,
    originAt: (path) => {
      for (let length = path.length; length >= 0; length -= 1) {
        const origin = origins.get(JSON.stringify(path.slice(0, length)));
        if (origin !== undefined) return origin;
      }
      return { layer: { layer: "default", tree: {} }, path: [] };
    },
  };
};
