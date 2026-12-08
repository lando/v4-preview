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
 * All environment spellings share one layer; direct aliases must agree.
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

/** Keys an environment variable sets only whole, as one JSON value of this shape, never entry by entry. */
/** Keys whose value every layer supplies whole: a later layer replaces it, never merges into it. */
const WHOLE_VALUE_KEYS = [
  [["serviceDefaults", "environment"], "object"],
  [["serviceDefaults", "labels"], "object"],
  [["commandAliases", "custom"], "object"],
  [["commandAliases", "disabled"], "array"],
] as const;

export const isWholeValuePath = (path: readonly string[]): boolean =>
  WHOLE_VALUE_KEYS.some(([whole]) => samePath(whole, path));

// `commandAliases` -> `COMMAND_ALIASES`, the inverse of `segmentToKey`.
const keyToSegment = (key: string): string => key.replace(/[A-Z]/g, (char) => `_${char}`).toUpperCase();

const samePath = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((segment, index) => segment === right[index]);

/** The variable that sets `path` whole: its friendly alias when it has one, else the generic overlay. */
const wholeValueVariable = (path: readonly string[]): string =>
  FRIENDLY_ENV_OVERLAYS.find(([, friendly]) => samePath(friendly, path))?.[0] ??
  `${ENV_OVERLAY_PREFIX}${path.map(keyToSegment).join("__")}`;

const rejectedSetting = (variable: string, path: readonly string[]): RejectedEnvSetting | undefined => {
  // `serviceDefaults.env_file` names files beside one app's Landofile, so global config never sets it.
  if (path[0] === "serviceDefaults" && path[1] === "envFile")
    return {
      variable,
      path: ["serviceDefaults", "env_file"],
      message: `${variable} sets serviceDefaults.env_file, which only an app's Landofile sets.`,
      suggestion: `Unset ${variable} and set serviceDefaults.env_file in the app's Landofile instead.`,
    };
  const key = WHOLE_VALUE_KEYS.find(
    ([whole]) => path.length > whole.length && samePath(whole, path.slice(0, whole.length)),
  );
  if (key === undefined) return undefined;
  const [whole, shape] = key;
  return {
    variable,
    path,
    message: `${variable} sets one entry of ${whole.join(".")}, which the environment sets only as a whole.`,
    suggestion: `Unset ${variable} and set ${wholeValueVariable(whole)} to the whole JSON ${shape} instead.`,
  };
};

type EnvSetting = { readonly variable: string; readonly path: readonly string[]; readonly value: unknown };

const prefixOf = (prefix: readonly string[], path: readonly string[]): boolean =>
  prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);

export const rejectedEnvSettingAffects = (setting: RejectedEnvSetting, path: readonly string[]): boolean =>
  prefixOf(setting.path, path) || prefixOf(path, setting.path);

type BlockedSetting = {
  readonly path: readonly string[];
  readonly settings: EnvSetting[];
  readonly parentCount: number;
};

const conflict = ({ path, settings, parentCount }: BlockedSetting): RejectedEnvSetting | undefined => {
  const [first, ...others] = settings;
  if (first === undefined) return undefined;
  const names = [first.variable, ...others.map(({ variable }) => variable)].join(", ");
  return {
    variable: first.variable,
    path,
    reason: "env-conflict",
    related: others.map(({ variable, path }) => ({ variable, path })),
    message: "Conflicting environment settings.",
    suggestion:
      parentCount > 0
        ? `Make ${settings
            .slice(0, parentCount)
            .map(({ variable }) => variable)
            .join(", ")} a JSON object or unset ${settings
            .slice(parentCount)
            .map(({ variable }) => variable)
            .join(", ")}.`
        : `Set only one of ${names}, or give them the same value.`,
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
  const blocked: BlockedSetting[] = [];
  const applied = new Map<string, readonly EnvSetting[]>();
  const clearVariablesAt = (path: readonly string[]): void => {
    for (const previous of variables.keys()) {
      const segments: unknown = JSON.parse(previous);
      if (Array.isArray(segments) && prefixOf(path, segments)) {
        variables.delete(previous);
      }
    }
  };
  const collect = (name: string, path: readonly string[], parsed: unknown): void => {
    const rejection = rejectedSetting(name, path);
    if (rejection !== undefined) {
      rejected.push(rejection);
      return;
    }
    if (
      path[0] === "serviceDefaults" &&
      !(path.length === 2 && (path[1] === "environment" || path[1] === "labels"))
    )
      return;
    if (
      path.length === 1 &&
      path[0] !== undefined &&
      Object.hasOwn(ROOT_ENV_VARIABLES, path[0]) &&
      parsed === ""
    )
      return;
    const key = JSON.stringify(path);
    const group = groups.get(key) ?? [];
    group.push({ variable: name, path, value: parsed });
    groups.set(key, group);
  };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const root = Object.entries(ROOT_ENV_VARIABLES).find(([, variable]) => variable === name);
    if (root !== undefined) {
      collect(name, [root[0]], value);
      continue;
    }
    const friendly = FRIENDLY_ENV_OVERLAYS.find(([variable]) => variable === name);
    if (friendly !== undefined) {
      collect(name, friendly[1], parseOverlayValue(value, friendly[1]));
      continue;
    }
    if (!name.startsWith(ENV_OVERLAY_PREFIX)) continue;
    const path = name.slice(ENV_OVERLAY_PREFIX.length).split("__").filter(Boolean).map(segmentToKey);
    if (path.length === 0) continue;
    if (path[0] === "hostEvents") continue;
    if (path[0] === "appEnv" || path[0] === "appLabels") continue;
    if (path[0] === "router" && path[1] === "portHelper") continue;
    let parsed = parseOverlayValue(value, path);
    if (path.length === 1 && path[0] === "router" && isNonArrayObject(parsed)) {
      const { portHelper: _portHelper, ...router } = parsed;
      parsed = router;
    }
    collect(name, path, parsed);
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
      prior.settings.push(...group);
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
      blocked.push({ path: ancestor, settings: [...related, ...group], parentCount: related.length });
      continue;
    }
    if (others.some(({ value }) => !isDeepStrictEqual(first.value, value))) {
      blocked.push({ path: first.path, settings: group, parentCount: 0 });
      continue;
    }
    clearVariablesAt(first.path);
    assignDeep(overlay, first.path, first.value);
    variables.set(key, first.variable);
    applied.set(key, group);
  }
  for (const block of blocked) {
    const { path } = block;
    const issue = conflict(block);
    if (issue !== undefined) rejected.push(issue);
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

/** Root slots supplied by the caller, including invalid or ambiguous assignments. */
export const suppliedRootEnvVariables = (env: Record<string, string | undefined>): readonly string[] => {
  const { tree, rejected } = envOverlayWithVariables(env);
  return Object.entries(ROOT_ENV_VARIABLES)
    .filter(
      ([key]) =>
        Object.hasOwn(tree, key) || rejected.some((setting) => rejectedEnvSettingAffects(setting, [key])),
    )
    .map(([, variable]) => variable);
};
