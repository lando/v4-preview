/**
 * `@lando/paths` — the single, Effect-free, OCLIF-free primitive that owns
 * Lando's four roots and every path derived from them. Core re-exports this
 * module as the semver-stable `@lando/core/paths` subpath.
 *
 * This module constructs no `Context.Service` and imports neither `effect` nor
 * `@oclif/core`, so it is safe on the level-`none` cold-start fast path,
 * inside `scripts/`, and for embedding hosts / plugin utilities that need a path
 * before (or without) a runtime. Only a type-only `@lando/sdk` import is used.
 *
 * Resolution order, per root:
 *   explicit `RootOverrides` field
 *     → agreeing environment aliases: `LANDO_CONFIG__<ROOT>` and
 *       `LANDO_USER_CONF_ROOT` / `LANDO_USER_CACHE_ROOT` / `LANDO_USER_DATA_ROOT`
 *       / `LANDO_SYSTEM_PLUGIN_ROOT`
 *     → value from `config.yml`, then lexical `config.d/*.yml` overlays
 *     → platform default.
 * Empty root variables are absent. Roots with conflicting aliases or
 * invalid values never fall back to a lower layer; an explicit override still
 * selects its root, without making the environment valid for full decoding.
 *
 * The `userConfRoot` self-reference rule holds: `config.yml` is located from the
 * conf root that was fixed by option/env/default, and a `userConfRoot` value
 * inside user files never relocates that same load. Host config shares the
 * explicit-override tier; disabling sources.env also disables LANDO root env
 * variables. Platform identity variables still determine platform defaults.
 */

import { createHash } from "node:crypto";

// Type-only: keeps `effect` off the level-`none` cold-start fast path. The
// canonical shapes live in `@lando/sdk/services`; this module owns only the
// runtime resolvers and re-exports the types for `@lando/paths` consumers.
import type { HostPlatform } from "@lando/sdk/schema";
import type { LandoPaths, LandoRoots, RootOverrides } from "@lando/sdk/services";

import {
  type ConfigLayer,
  type ConfigSourceInputs,
  InvalidConfigRoot,
  type MergedConfigSources,
  RejectedEnvRoot,
  coldSettings,
  mergeGlobalConfigSources,
  readGlobalConfigSources,
  usableRoot,
} from "./config-sources.ts";
import { rejectedEnvSettingAffects } from "./overlay.ts";
import { joinFor, normalizeHostPlatform } from "./paths-platform.ts";

export type { LandoPaths, LandoRoots, RootOverrides } from "@lando/sdk/services";
export { isPathWithin } from "./containment.ts";
export { expandHostHomePath, normalizeHostPlatform, resolveHostHome } from "./paths-platform.ts";
export { sameRealpath } from "./realpath-equivalence.ts";

// --- root resolution ---------------------------------------------------------

const resolveLandoRootsForPlatform = (
  overrides: PathInputs,
  platform: HostPlatform,
  required?: readonly (keyof LandoRoots)[],
): LandoRoots => {
  const layers = readGlobalConfigSources({
    env: overrides.env ?? process.env,
    sources: overrides.sources ?? { user: true, env: true },
    host: overrides.host,
    rootOverrides: { ...overrides, platform },
    platform,
  });
  return resolveLandoRootsFromSources(layers, required);
};

export const resolveLandoRootsFromSources = (
  layers: readonly ConfigLayer[],
  required?: readonly (keyof LandoRoots)[],
  merged = mergeGlobalConfigSources(layers),
): LandoRoots => {
  const root = checkedRootReader(layers, merged, [
    "userConfRoot",
    "userCacheRoot",
    "userDataRoot",
    "systemPluginRoot",
  ]);
  const roots = {
    userConfRoot: root("userConfRoot"),
    userCacheRoot: root("userCacheRoot"),
    userDataRoot: root("userDataRoot"),
    systemPluginRoot: root("systemPluginRoot"),
  };
  // A rejected file contributes no tree. A consumer that will act on a root must
  // not mistake that for an absent setting, unless a later layer fixes the root.
  if (required !== undefined) {
    for (const [index, layer] of layers.entries()) {
      if (!("error" in layer) || layer.error === undefined) continue;
      for (const key of required) {
        if (key === "userConfRoot") continue; // Fixed before discovering any file.
        if (layers.indexOf(merged.originAt([key]).layer) <= index) throw layer.error;
      }
    }
  }
  return roots;
};

const checkedRootReader = <K extends keyof LandoRoots>(
  layers: readonly ConfigLayer[],
  { tree, originAt }: MergedConfigSources,
  keys: readonly K[],
): ((key: K) => string) => {
  const unresolved = keys.filter((key) => !usableRoot(tree[key]) || originAt([key]).layer.layer !== "host");
  for (const layer of layers) {
    if (layer.layer !== "env") continue;
    const rejected = layer.rejected.filter((setting) =>
      unresolved.some((key) => rejectedEnvSettingAffects(setting, [key])),
    );
    if (rejected.length > 0) throw new RejectedEnvRoot(rejected);
  }
  return (key) => {
    const value = tree[key];
    if (!usableRoot(value)) throw new InvalidConfigRoot(originAt([key]));
    return value;
  };
};

export type PathInputs = RootOverrides & Pick<Partial<ConfigSourceInputs>, "host" | "sources">;

const discoveryFromLayers = (
  layers: readonly ConfigLayer[],
  merged: MergedConfigSources,
  platform: HostPlatform,
) => {
  const userConfRoot = checkedRootReader(layers, merged, ["userConfRoot"])("userConfRoot");
  return { userConfRoot, configFile: joinFor(platform)(userConfRoot, "config.yml") };
};

/** One acquisition for an invocation. Root refusal is evaluated only when a consumer needs that root. */
export const captureColdConfig = (overrides: PathInputs = {}) => {
  const env = { ...(overrides.env ?? process.env) };
  const platform = normalizeHostPlatform({ platform: overrides.platform, env: overrides.env });
  const inputs: ConfigSourceInputs = {
    env,
    platform,
    rootOverrides: overrides,
    host: overrides.host,
    sources: overrides.sources ?? { user: true, env: true },
  };
  const layers = readGlobalConfigSources(inputs);
  const merged = mergeGlobalConfigSources(layers);
  const roots = (required?: readonly (keyof LandoRoots)[]) =>
    resolveLandoRootsFromSources(layers, required, merged);
  return {
    layers,
    inputs,
    env,
    setting: coldSettings(layers, merged),
    discovery: () => discoveryFromLayers(layers, merged, platform),
    roots,
    paths: (required?: readonly (keyof LandoRoots)[]) => makeLandoPathsFromRoots(roots(required), platform),
  };
};
export type ColdConfigSnapshot = ReturnType<typeof captureColdConfig>;

/** Locate configuration for inspection or repair without selecting other roots or reading user files. */
export const resolveConfigDiscovery = (
  overrides: PathInputs = {},
): { readonly userConfRoot: string; readonly configFile: string } => {
  const platform = normalizeHostPlatform({ platform: overrides.platform, env: overrides.env });
  const layers = readGlobalConfigSources({
    env: overrides.env ?? process.env,
    sources: { user: false, env: overrides.sources?.env ?? true },
    host: overrides.host,
    rootOverrides: { ...overrides, platform },
    platform,
  });
  return discoveryFromLayers(layers, mergeGlobalConfigSources(layers), platform);
};

export const resolveLandoRoots = (
  overrides: PathInputs = {},
  required?: readonly (keyof LandoRoots)[],
): LandoRoots => {
  const platform = normalizeHostPlatform({ platform: overrides.platform, env: overrides.env });
  return resolveLandoRootsForPlatform(overrides, platform, required);
};

// --- app-name sanitization + app-root fingerprint ----------------------------

export const sanitizeAppName = (appName: string): string => {
  const cleaned = appName.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  // Reject all-dot names (`.`, `..`, `...`) so they can't escape the
  // `<cacheRoot>/apps/<name>/` namespace via path normalization.
  if (cleaned.length === 0 || /^\.+$/u.test(cleaned)) return "unnamed";
  return cleaned;
};

// Short, stable fingerprint of an absolute app root path. Two apps that share
// `name:` but live in different directories must not overwrite each other's
// app-scoped caches; 12 hex chars (48 bits) avoids collisions across one user's
// filesystem while keeping the dir name grep-friendly.
const appRootFingerprint = (appRoot: string): string =>
  createHash("sha256").update(appRoot).digest("hex").slice(0, 12);

// --- derived path factory ----------------------------------------------------

export const managedFileLedgerPath = (
  userDataRoot: string,
  appId: string,
  platform = normalizeHostPlatform(),
): string => joinFor(platform)(userDataRoot, "managed-files", appId, "ledger.json");

export const globalAppRootPath = (userDataRoot: string, platform = normalizeHostPlatform()): string =>
  joinFor(platform)(userDataRoot, "global");

export const databaseAdminSeedPath = (userDataRoot: string, platform = normalizeHostPlatform()): string =>
  joinFor(platform)(userDataRoot, "db-admin", "key.v1");

type RuntimeLayoutPaths = Pick<
  LandoPaths,
  | "runtimeDir"
  | "runtimeBinDir"
  | "runtimeRunDir"
  | "runtimeStorageDir"
  | "runtimeConfigDir"
  | "providerSocketPath"
  | "providerPidPath"
>;

/** Runtime layout under one data root, for callers that know only `userDataRoot`. */
export const runtimeLayoutPaths = (
  userDataRoot: string,
  platform = normalizeHostPlatform(),
): RuntimeLayoutPaths => {
  const j = joinFor(platform);
  return {
    runtimeDir: j(userDataRoot, "runtime"),
    runtimeBinDir: j(userDataRoot, "runtime", "bin"),
    runtimeRunDir: j(userDataRoot, "runtime", "run"),
    runtimeStorageDir: j(userDataRoot, "runtime", "storage"),
    runtimeConfigDir: j(userDataRoot, "runtime", "config"),
    providerSocketPath: j(userDataRoot, "runtime", "run", "podman.sock"),
    providerPidPath: j(userDataRoot, "runtime", "run", "podman.pid"),
  };
};

/** Edited config buffers kept when a config `edit` could not merge with another writer's change. */
export const configEditRecoveryDir = (userDataRoot: string, platform = normalizeHostPlatform()): string =>
  joinFor(platform)(userDataRoot, "config-recovery");

export const UPDATE_HANDOFF_NAMESPACE = "update-handoff";

/** Durable deferred update receipts, discoverable before loading the runtime. */
export const updateHandoffDir = (userDataRoot: string, platform = normalizeHostPlatform()): string =>
  joinFor(platform)(userDataRoot, UPDATE_HANDOFF_NAMESPACE);

/**
 * Cache directory for immutable digest-named network-trust CA bundles used by
 * embedded Bun children (NODE_EXTRA_CA_CERTS / --cafile). Under userCacheRoot so
 * bundles are disposable and never carry credentials.
 */
export const networkTrustCaBundlesDir = (userCacheRoot: string, platform = normalizeHostPlatform()): string =>
  joinFor(platform)(userCacheRoot, "network-trust", "ca-bundles");

/** Absolute path for one digest-named PEM bundle under {@link networkTrustCaBundlesDir}. */
export const networkTrustCaBundlePath = (
  userCacheRoot: string,
  digest: string,
  platform = normalizeHostPlatform(),
): string => joinFor(platform)(networkTrustCaBundlesDir(userCacheRoot, platform), `${digest}.pem`);

/**
 * Resolve every root and return builders for every derived path in the catalog.
 * App-scoped builders sanitize app names and fingerprint the app root so two
 * apps sharing a `name:` never collide.
 */
export const makeLandoPaths = (
  overrides: PathInputs = {},
  required?: readonly (keyof LandoRoots)[],
): LandoPaths => {
  const platform = normalizeHostPlatform({ platform: overrides.platform, env: overrides.env });
  const roots = resolveLandoRootsForPlatform(overrides, platform, required);
  return makeLandoPathsFromRoots(roots, platform);
};

/** Build derived paths from an already resolved runtime snapshot without reading sources. */
export const makeLandoPathsFromRoots = (roots: LandoRoots, platform: HostPlatform): LandoPaths => {
  const j = joinFor(platform);

  const { userConfRoot, userCacheRoot, userDataRoot, systemPluginRoot } = roots;

  const appCacheDir = (appName: string, appRoot: string): string =>
    j(userCacheRoot, "apps", `${sanitizeAppName(appName)}-${appRootFingerprint(appRoot)}`);

  return {
    roots,
    platform,
    // userData-scoped
    pluginsDir: j(userDataRoot, "plugins"),
    pluginStateDir: (pluginId: string) => j(userDataRoot, "plugins", pluginId),
    appPluginsDir: (appId: string) => j(userDataRoot, "apps", appId, "plugins"),
    binDir: j(userDataRoot, "bin"),
    installRecordFile: j(userDataRoot, "install", "record.json"),
    keysDir: j(userDataRoot, "keys"),
    certsDir: j(userDataRoot, "certs"),
    ...runtimeLayoutPaths(userDataRoot, platform),
    hostProxyRunRoot: j(userDataRoot, "run"),
    hostProxyRunDir: (appId: string, appRoot: string) =>
      j(userDataRoot, "run", `${sanitizeAppName(appId)}-${appRootFingerprint(appRoot)}`),
    agentRelayRunDir: (kind: "ssh" | "gpg", appId: string, appRoot: string) =>
      j(userDataRoot, "run", `${sanitizeAppName(appId)}-${appRootFingerprint(appRoot)}-${kind}-agent`),
    globalAppRoot: globalAppRootPath(userDataRoot, platform),
    snapshotsDir: j(userDataRoot, "snapshots"),
    ownerSnapshotsDir: (ownerKey: string) => j(userDataRoot, "snapshots", ownerKey),
    managedFileLedger: (appId: string) => managedFileLedgerPath(userDataRoot, appId, platform),
    scratchDir: j(userDataRoot, "scratch"),
    tunnelRunDir: j(userDataRoot, "run", "tunnels"),
    shellHistoryFile: (appName: string, appRoot: string) =>
      j(userDataRoot, "shell", `${sanitizeAppName(appName)}-${appRootFingerprint(appRoot)}`, "history"),
    fileSyncSessionsDir: j(userDataRoot, "file-sync", "sessions"),
    // userCache-scoped
    logsDir: j(userCacheRoot, "logs"),
    toolDownloadsDir: (toolId: string) => j(userCacheRoot, "tool-downloads", toolId),
    transferStagingDir: j(userCacheRoot, "transfer-staging"),
    appCacheDir,
    appPlanCacheFile: (appName: string, appRoot: string) => j(appCacheDir(appName, appRoot), "plan.bin"),
    // systemPluginRoot-scoped
    systemPluginsDir: j(systemPluginRoot, "plugins"),
    // userConf-scoped
    configFile: j(userConfRoot, "config.yml"),
    configDir: userConfRoot,
    userIncludesDir: j(userConfRoot, "includes"),
    globalConfigFile: j(userConfRoot, "global.config.yml"),
    pluginTrustFile: j(userConfRoot, "plugin-trust.yml"),
  };
};
