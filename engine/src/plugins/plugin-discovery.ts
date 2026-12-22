/**
 * Installed-plugin discovery and contribution lookup.
 *
 * Walks the user/app installed-plugin registries (loading each package through
 * {@link loadInstalledPlugin}), tolerates and logs per-plugin failures, and
 * merges sources with last-source-wins override semantics. Also holds the
 * predicates/finders that resolve a service type, service feature, or app feature from a bundled
 * or external plugin's imported module.
 */

import { PluginLoadError, PluginManifestError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { PluginManifest } from "@lando/sdk/schema";
import type {
  AppFeatureDefinition,
  Logger,
  ServiceFeatureDefinition,
  ServiceType,
} from "@lando/sdk/services";
import { type Context, Effect } from "effect";

import { type ExternalPluginModule, loadInstalledPlugin } from "./installed-plugin-loader.ts";
import { readInstalledPluginRegistry } from "./installed-registry.ts";
import { pluginManifestError } from "./plugin-module-path.ts";

export type PluginSourceKind = "bundled" | "system" | "user" | "app" | "explicit";

export interface DiscoveredPlugin {
  readonly source: PluginSourceKind;
  readonly manifest: PluginManifest;
  readonly module?: ExternalPluginModule | LandoPluginModule;
}

const hasStringId = (value: unknown): value is { readonly id: string } =>
  typeof value === "object" && value !== null && "id" in value && typeof value.id === "string";

const hasFinitePriority = (value: { readonly id: string }): boolean =>
  "priority" in value && typeof value.priority === "number" && Number.isFinite(value.priority);

const optionalFunction = (value: object, key: string): boolean =>
  !(key in value) ||
  (value as Record<string, unknown>)[key] === undefined ||
  typeof (value as Record<string, unknown>)[key] === "function";

const isAppFeature = (value: unknown): value is AppFeatureDefinition =>
  hasStringId(value) && hasFinitePriority(value) && "apply" in value && typeof value.apply === "function";

/**
 * An app feature must declare at least one of `activatedBy` or `selectors`.
 * An entry with neither is unscoped (it would run on every service draft) and
 * is rejected at load.
 */
const isScopedAppFeature = (feature: AppFeatureDefinition): boolean =>
  feature.activatedBy !== undefined || feature.selectors !== undefined;

export const ensureScopedAppFeature = (
  feature: AppFeatureDefinition,
): Effect.Effect<AppFeatureDefinition, PluginLoadError> =>
  isScopedAppFeature(feature)
    ? Effect.succeed(feature)
    : Effect.fail(
        new PluginLoadError({
          message: `App feature ${feature.id} declares neither activatedBy nor selectors; it must declare at least one.`,
          pluginName: "@lando/core",
          remediation: `Declare activatedBy or selectors on app feature ${feature.id}.`,
        }),
      );

/**
 * One contribution lookup for every kind: the module map entry registered
 * under `id`, accepted only when its own declared id matches that key, so a
 * plugin cannot register one contribution under another's name. First plugin
 * in discovery order wins, matching service-type and app-feature lookup.
 */
const externalContribution = <T extends { readonly id: string }>(
  plugin: DiscoveredPlugin,
  kind: "appFeatures" | "serviceTypes" | "serviceFeatures",
  id: string,
  guard: (value: unknown) => value is T,
): T | undefined => {
  const contributions = plugin.module?.[kind];
  if (!(contributions instanceof Map)) return undefined;
  const contribution: unknown = contributions.get(id);
  return guard(contribution) && contribution.id === id ? contribution : undefined;
};

const findExternalContribution = <T extends { readonly id: string }>(
  plugins: ReadonlyArray<DiscoveredPlugin>,
  kind: "appFeatures" | "serviceTypes" | "serviceFeatures",
  id: string,
  guard: (value: unknown) => value is T,
): T | undefined => {
  for (const plugin of plugins) {
    const contribution = externalContribution(plugin, kind, id, guard);
    if (contribution !== undefined) return contribution;
  }
  return undefined;
};

export const externalAppFeature = (plugin: DiscoveredPlugin, id: string): AppFeatureDefinition | undefined =>
  externalContribution(plugin, "appFeatures", id, isAppFeature);

const isServiceType = (value: unknown): value is ServiceType =>
  hasStringId(value) && "resolve" in value && typeof value.resolve === "function";

export const findExternalServiceType = (
  plugins: ReadonlyArray<DiscoveredPlugin>,
  id: string,
): ServiceType | undefined => findExternalContribution(plugins, "serviceTypes", id, isServiceType);

const isServiceFeature = (value: unknown): value is ServiceFeatureDefinition =>
  hasStringId(value) &&
  hasFinitePriority(value) &&
  "apply" in value &&
  typeof value.apply === "function" &&
  optionalFunction(value, "validateEffective") &&
  optionalFunction(value, "declareEndpoints") &&
  (!("requires" in value) || value.requires === undefined || Array.isArray(value.requires));

export const findExternalServiceFeature = (
  plugins: ReadonlyArray<DiscoveredPlugin>,
  id: string,
): ServiceFeatureDefinition | undefined =>
  findExternalContribution(plugins, "serviceFeatures", id, isServiceFeature);

const warnPluginDiscoveryFailure = (
  logger: Context.Service.Shape<typeof Logger> | undefined,
  source: "system" | "user" | "app",
  pluginName: string,
  cause: PluginManifestError | PluginLoadError,
): Effect.Effect<void> =>
  logger === undefined
    ? Effect.void
    : logger
        .warn(
          `Plugin discovery from ${source} source failed for ${pluginName}; skipping that plugin. ${cause._tag}: ${cause.message}`,
        )
        .pipe(Effect.catch(() => Effect.void));

export const discoverInstalledPlugins = (
  source: "system" | "user" | "app",
  pluginsRoot: string,
  logger: Context.Service.Shape<typeof Logger> | undefined,
): Effect.Effect<ReadonlyArray<DiscoveredPlugin>> =>
  Effect.tryPromise({
    try: async () => readInstalledPluginRegistry(pluginsRoot),
    catch: (cause) =>
      pluginManifestError(
        `Failed to discover ${source} plugins from ${pluginsRoot}`,
        cause,
        `Check that the installed-plugin registry in ${pluginsRoot} is readable and valid JSON.`,
      ),
  }).pipe(
    Effect.flatMap((registry) =>
      Effect.forEach(Object.values(registry), (entry) =>
        Effect.tryPromise({
          try: async () => ({ source, ...(await loadInstalledPlugin(entry.path)) }),
          catch: (cause) =>
            cause instanceof PluginManifestError || cause instanceof PluginLoadError
              ? cause
              : pluginManifestError(
                  `Failed to discover ${source} plugin ${entry.name} from ${entry.path}`,
                  cause,
                  `Check package.json in ${entry.path} and correct the reported plugin errors.`,
                ),
        }).pipe(
          Effect.map((plugin) => [plugin] as ReadonlyArray<DiscoveredPlugin>),
          Effect.catch((cause) =>
            Effect.as(
              warnPluginDiscoveryFailure(logger, source, entry.name, cause),
              [] as ReadonlyArray<DiscoveredPlugin>,
            ),
          ),
        ),
      ),
    ),
    Effect.map((plugins) => plugins.flat()),
    Effect.catch((cause) =>
      Effect.as(
        warnPluginDiscoveryFailure(logger, source, "registry", cause),
        [] as ReadonlyArray<DiscoveredPlugin>,
      ),
    ),
  );

export const mergeDiscoveredPlugins = Effect.fnUntraced(function* (
  sources: ReadonlyArray<ReadonlyArray<DiscoveredPlugin>>,
  logger: Context.Service.Shape<typeof Logger> | undefined,
): Effect.fn.Return<ReadonlyArray<DiscoveredPlugin>> {
  const merged = new Map<string, DiscoveredPlugin>();
  for (const source of sources) {
    for (const plugin of source) {
      const existing = merged.get(plugin.manifest.name);
      if (existing !== undefined && logger !== undefined) {
        yield* logger
          .warn(
            `Plugin ${plugin.manifest.name} from ${plugin.source} source overrides ${existing.source} source.`,
          )
          .pipe(Effect.catch(() => Effect.void));
      }
      merged.set(plugin.manifest.name, plugin);
    }
  }
  return [...merged.values()];
});

export const systemPluginsFromModules = (
  modules: ReadonlyArray<LandoPluginModule>,
): ReadonlyArray<DiscoveredPlugin> =>
  modules.map((module) => ({
    source: "bundled",
    manifest: module.manifest,
    module,
  }));
