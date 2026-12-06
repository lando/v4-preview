import { isDeepStrictEqual } from "node:util";

/**
 * Effect-free environment projection shared by layered config acquisition
 * and cold-start readers. Root discovery and merging live in config-sources.ts.
 */

export const ENV_OVERLAY_PREFIX = "LANDO_CONFIG__";

const FRIENDLY_ENV_OVERLAYS = [
  ["LANDO_NOTIFY_ENABLED", ["notify", "enabled"]],
  ["LANDO_NOTIFY_THRESHOLD_MS", ["notify", "thresholdMs"]],
  ["LANDO_NOTIFY_COMMANDS", ["notify", "commands"]],
  ["LANDO_NETWORK_CA_INJECT_INTO_SERVICES", ["network", "ca", "injectIntoServices"]],
  ["LANDO_NETWORK_PROXY_INJECT_INTO_SERVICES", ["network", "proxy", "injectIntoServices"]],
  ["LANDO_ROUTER_HTTP_PORT", ["router", "httpPort"]],
  ["LANDO_ROUTER_HTTPS_PORT", ["router", "httpsPort"]],
  ["LANDO_ROUTER_BIND_ADDRESS", ["router", "bindAddress"]],
  ["LANDO_ROUTER_HTTP_FALLBACKS", ["router", "httpFallbacks"]],
  ["LANDO_ROUTER_HTTPS_FALLBACKS", ["router", "httpsFallbacks"]],
  ["LANDO_SERVICE_DEFAULTS_ENVIRONMENT", ["serviceDefaults", "environment"]],
  ["LANDO_SERVICE_DEFAULTS_LABELS", ["serviceDefaults", "labels"]],
] as const;

// `default_provider_id` / `DEFAULT_PROVIDER_ID` -> camelCase key `defaultProviderId`.
const segmentToKey = (segment: string): string =>
  segment.toLowerCase().replace(/_+([a-z0-9])/g, (_match, char: string) => char.toUpperCase());

const isTelemetryEnabledPath = (path: ReadonlyArray<string>): boolean =>
  path.length === 2 && path[0] === "telemetry" && path[1] === "enabled";

const parseTelemetryEnabledOverlay = (raw: string): boolean => raw === "1" || raw.toLowerCase() === "true";

// JSON-parseable values become objects/arrays/numbers/booleans/null; anything
// else (e.g. a bare `podman`) is kept verbatim as a string.
const parseOverlayValue = (raw: string, path: ReadonlyArray<string>): unknown => {
  if (raw === "" && path.length === 1 && path[0] === "defaultProviderId") return null;
  if (isTelemetryEnabledPath(path)) return parseTelemetryEnabledOverlay(raw);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
};

const isNonArrayObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const assignDeep = (target: Record<string, unknown>, path: ReadonlyArray<string>, value: unknown): void => {
  let cursor = target;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index] as string;
    const existing = cursor[key];
    if (!isNonArrayObject(existing)) {
      const nested: Record<string, unknown> = {};
      cursor[key] = nested;
      cursor = nested;
    } else {
      cursor = existing;
    }
  }
  cursor[path[path.length - 1] as string] = value;
};

/**
 * Generic `LANDO_CONFIG__path__to__value` overlays are applied first;
 * friendly env aliases take precedence.
 */
export const envOverlay = (env: Record<string, string | undefined> = process.env): Record<string, unknown> =>
  envOverlayWithVariables(env).tree;

export interface RejectedEnvSetting {
  readonly variable: string;
  readonly path: readonly string[];
  readonly message: string;
  readonly suggestion: string;
  readonly reason?: "env-conflict";
  readonly related?: ReadonlyArray<{ readonly variable: string; readonly path: readonly string[] }>;
}

type EnvSetting = { readonly variable: string; readonly path: readonly string[]; readonly value: unknown };

const prefixOf = (prefix: readonly string[], path: readonly string[]): boolean =>
  prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);

export const rejectedEnvSettingAffects = (setting: RejectedEnvSetting, path: readonly string[]): boolean =>
  prefixOf(setting.path, path) || prefixOf(path, setting.path);

const conflict = (first: EnvSetting, others: readonly EnvSetting[]): RejectedEnvSetting => {
  const names = [first.variable, ...others.map(({ variable }) => variable)].join(", ");
  return {
    variable: first.variable,
    path: first.path,
    reason: "env-conflict",
    related: others.map(({ variable, path }) => ({ variable, path })),
    message: `Conflicting environment settings: ${names}.`,
    suggestion: `Unset all but one of ${names}.`,
  };
};

const ordinal = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Find the first non-object ancestor of a setting, including values inside JSON parents. */
const blockingPath = (
  tree: Record<string, unknown>,
  path: readonly string[],
): readonly string[] | undefined => {
  let cursor = tree;
  for (const [index, segment] of path.slice(0, -1).entries()) {
    if (!Object.hasOwn(cursor, segment)) return undefined;
    const value = cursor[segment];
    if (!isNonArrayObject(value)) return path.slice(0, index + 1);
    cursor = value;
  }
  return undefined;
};

export const envOverlayWithVariables = (
  env: Record<string, string | undefined>,
): {
  readonly tree: Record<string, unknown>;
  readonly variables: ReadonlyMap<string, string>;
  readonly rejected: ReadonlyArray<RejectedEnvSetting>;
} => {
  const overlay: Record<string, unknown> = {};
  const variables = new Map<string, string>();
  const rejected: RejectedEnvSetting[] = [];
  const groups = new Map<string, EnvSetting[]>();
  const blocked: { readonly path: readonly string[]; readonly settings: readonly EnvSetting[] }[] = [];
  const applied = new Map<string, readonly EnvSetting[]>();
  const clearVariablesAt = (path: readonly string[]): void => {
    for (const previous of variables.keys()) {
      const segments: unknown = JSON.parse(previous);
      if (Array.isArray(segments) && prefixOf(path, segments)) {
        variables.delete(previous);
      }
    }
  };
  const assign = (name: string, path: readonly string[], value: unknown): void => {
    clearVariablesAt(path);
    assignDeep(overlay, path, value);
    variables.set(JSON.stringify(path), name);
  };
  for (const [key, value] of Object.entries(rootEnvOverlay(env))) {
    const name = ROOT_ENV_VARIABLES[key];
    if (name !== undefined) {
      assign(name, [key], value);
      applied.set(JSON.stringify([key]), [{ variable: name, path: [key], value }]);
    }
  }
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !name.startsWith(ENV_OVERLAY_PREFIX)) continue;
    const rawPath = name.slice(ENV_OVERLAY_PREFIX.length);
    const segments = rawPath.split("__").filter((segment) => segment.length > 0);
    if (segments.length === 0) continue;
    const path = segments.map(segmentToKey);
    if (path[0] === "hostEvents") continue;
    if (path[0] === "appEnv" || path[0] === "appLabels") continue;
    if (path[0] === "router" && path[1] === "portHelper") continue;
    if (
      path[0] === "serviceDefaults" &&
      !(path.length === 2 && (path[1] === "environment" || path[1] === "labels"))
    )
      continue;
    let parsed = parseOverlayValue(value, path);
    if (path.length === 1 && path[0] === "router" && isNonArrayObject(parsed)) {
      const { portHelper: _portHelper, ...router } = parsed;
      parsed = router;
    }
    if (
      path.length === 1 &&
      path[0] !== undefined &&
      Object.hasOwn(ROOT_ENV_VARIABLES, path[0]) &&
      parsed === ""
    )
      continue;
    const key = JSON.stringify(path);
    const group = groups.get(key) ?? [];
    group.push({ variable: name, path, value: parsed });
    groups.set(key, group);
  }
  const ordered = [...groups.entries()].sort(
    ([left, a], [right, b]) => (a[0]?.path.length ?? 0) - (b[0]?.path.length ?? 0) || ordinal(left, right),
  );
  for (const [key, group] of ordered) {
    group.sort((a, b) => ordinal(a.variable, b.variable));
    const [first, ...others] = group;
    if (first === undefined) continue;
    const prior = blocked.find(({ path }) => prefixOf(path, first.path));
    if (prior !== undefined) {
      rejected.push(conflict(first, [...others, ...prior.settings]));
      continue;
    }
    const ancestor = blockingPath(overlay, first.path);
    if (ancestor !== undefined) {
      let related: readonly EnvSetting[] = [];
      for (let depth = ancestor.length; depth > 0; depth -= 1) {
        const owners = applied.get(JSON.stringify(ancestor.slice(0, depth)));
        if (owners !== undefined) {
          related = owners;
          break;
        }
      }
      rejected.push(conflict(first, [...others, ...related]));
      blocked.push({ path: ancestor, settings: [...group, ...related] });
      continue;
    }
    if (others.some(({ value }) => !isDeepStrictEqual(first.value, value))) {
      rejected.push(conflict(first, others));
      blocked.push({ path: first.path, settings: group });
      continue;
    }
    assign(first.variable, first.path, first.value);
    applied.set(key, group);
  }
  for (const [name, path] of FRIENDLY_ENV_OVERLAYS) {
    const value = env[name];
    if (value === undefined) continue;
    assign(name, path, parseOverlayValue(value, path));
  }
  for (const { path } of blocked) {
    let cursor = overlay;
    let reachable = true;
    for (const segment of path.slice(0, -1)) {
      const child = cursor[segment];
      if (!isNonArrayObject(child)) {
        reachable = false;
        break;
      }
      cursor = child;
    }
    const key = path.at(-1);
    if (reachable && key !== undefined) delete cursor[key];
    clearVariablesAt(path);
  }
  return { tree: overlay, variables, rejected };
};

export const ROOT_ENV_VARIABLES: Readonly<Record<string, string>> = {
  userConfRoot: "LANDO_USER_CONF_ROOT",
  userCacheRoot: "LANDO_USER_CACHE_ROOT",
  userDataRoot: "LANDO_USER_DATA_ROOT",
  systemPluginRoot: "LANDO_SYSTEM_PLUGIN_ROOT",
};

export const rootEnvOverlay = (
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> => {
  const overlay: Record<string, unknown> = {};
  if (env.LANDO_USER_DATA_ROOT !== undefined && env.LANDO_USER_DATA_ROOT !== "")
    overlay.userDataRoot = env.LANDO_USER_DATA_ROOT;
  if (env.LANDO_USER_CONF_ROOT !== undefined && env.LANDO_USER_CONF_ROOT !== "")
    overlay.userConfRoot = env.LANDO_USER_CONF_ROOT;
  if (env.LANDO_USER_CACHE_ROOT !== undefined && env.LANDO_USER_CACHE_ROOT !== "")
    overlay.userCacheRoot = env.LANDO_USER_CACHE_ROOT;
  if (env.LANDO_SYSTEM_PLUGIN_ROOT !== undefined && env.LANDO_SYSTEM_PLUGIN_ROOT !== "")
    overlay.systemPluginRoot = env.LANDO_SYSTEM_PLUGIN_ROOT;
  return overlay;
};
