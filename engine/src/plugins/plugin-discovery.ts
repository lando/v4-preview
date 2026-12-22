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
import { type PluginManifest, ProviderCapabilities } from "@lando/sdk/schema";
import type {
  AppFeatureDefinition,
  Logger,
  ServiceFeatureDefinition,
  ServiceType,
} from "@lando/sdk/services";
import { type Context, Effect, Predicate, Result, Schema } from "effect";

import { type ExternalPluginModule, loadInstalledPlugin } from "./installed-plugin-loader.ts";
import { readInstalledPluginRegistry } from "./installed-registry.ts";
import { pluginManifestError } from "./plugin-module-path.ts";

export type PluginSourceKind = "bundled" | "system" | "user" | "app" | "explicit";

export interface DiscoveredPlugin {
  readonly source: PluginSourceKind;
  readonly manifest: PluginManifest;
  readonly module?: ExternalPluginModule | LandoPluginModule;
  /** Why this selected plugin's entry failed to import; only its own contributions fail. */
  readonly loadFailure?: PluginLoadError;
}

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

interface ContributionDefinitions {
  readonly appFeatures: AppFeatureDefinition;
  readonly serviceTypes: ServiceType;
  readonly serviceFeatures: ServiceFeatureDefinition;
}

type ContributionKind = keyof ContributionDefinitions;
type Requirement = readonly [field: string, accepts: (value: unknown) => boolean, expected: string];

const optional =
  (accepts: Requirement[1]): Requirement[1] =>
  (value) =>
    value === undefined || accepts(value);

const isCapabilityList = (value: unknown): boolean =>
  Array.isArray(value) &&
  Array.from(value).every(
    (key) => typeof key === "string" && Object.hasOwn(ProviderCapabilities.fields, key),
  );

const featureRequirements: readonly Requirement[] = [
  ["priority", Number.isFinite, "a finite number"],
  ["apply", Predicate.isFunction, "a function"],
  ["schema", optional(Schema.isSchema), "an Effect schema"],
  ["declareEndpoints", optional(Predicate.isFunction), "a function"],
];

const requirements: Readonly<Record<ContributionKind, readonly Requirement[]>> = {
  serviceFeatures: [
    ...featureRequirements,
    ["validateEffective", optional(Predicate.isFunction), "a function"],
    ["requires", optional(isCapabilityList), "an array of provider capability keys"],
  ],
  appFeatures: [
    ...featureRequirements,
    ["activatedBy", optional(Predicate.isObject), "an activation object"],
    ["selectors", optional(Predicate.isObject), "a selector object"],
    [
      "requires",
      optional(
        (value) =>
          Predicate.isObject(value) &&
          (value.providerCapabilities === undefined || isCapabilityList(value.providerCapabilities)) &&
          (value.globalServices === undefined ||
            (Array.isArray(value.globalServices) &&
              Array.from(value.globalServices).every(Predicate.isString))),
      ),
      "an object with provider capability keys or global service IDs",
    ],
  ],
  serviceTypes: [
    ["resolve", Predicate.isFunction, "a function"],
    ["schema", Schema.isSchema, "an Effect schema"],
    ["name", Predicate.isString, "a string"],
    ["base", (value) => value === "lando" || value === "l337", '"lando" or "l337"'],
    ["extends", optional(Predicate.isString), "a service type ID"],
  ],
};

type Reject = (requirement: string, problem: string, repair: string) => false;

const matchesContribution = <K extends ContributionKind>(
  value: unknown,
  { kind, id }: { readonly kind: K; readonly id: string },
  reject: Reject,
): value is ContributionDefinitions[K] => {
  if (!Predicate.isObject(value))
    return reject("definition", "it is not an object", "Export a definition object.");
  if (value.id !== id) return reject("id", "its id does not match its export key", `Set its id to "${id}".`);
  for (const [field, accepts, expected] of requirements[kind]) {
    if (!accepts(value[field]))
      return reject(field, `its ${field} is not ${expected}`, `Set ${field} to ${expected}.`);
  }
  if (kind === "appFeatures" && value.activatedBy === undefined && value.selectors === undefined) {
    return reject("scope", "it would run on every service", "Declare activatedBy or selectors.");
  }
  return true;
};

// Later sources replace the same plugin name in place. Across distinct names,
// the first valid contribution in that merged order wins.
export const findExternalContribution = <K extends ContributionKind>(
  plugins: ReadonlyArray<DiscoveredPlugin>,
  request: { readonly kind: K; readonly id: string },
): Result.Result<ContributionDefinitions[K] | undefined, PluginLoadError> => {
  const { kind, id } = request;
  let failure: PluginLoadError | undefined;
  for (const plugin of plugins) {
    const declared = plugin.manifest.contributes?.[kind]?.some(
      (ref) => (typeof ref === "string" ? ref : ref.id) === id,
    );
    const exports = plugin.module?.[kind];
    const exported = exports instanceof Map && exports.has(id);
    if (!declared && !exported) continue;

    const reject: Reject = (requirement, problem, repair) => {
      failure ??= new PluginLoadError({
        pluginName: plugin.manifest.name,
        message: `Plugin ${plugin.manifest.name} cannot register ${kind} contribution "${id}": ${problem}.`,
        remediation: repair,
        cause: { kind, id, requirement },
      });
      return false;
    };
    if (!declared) {
      reject("manifest", "its manifest does not declare it", `Declare "${id}" under contributes.${kind}.`);
    } else if (plugin.loadFailure !== undefined) {
      failure ??= plugin.loadFailure;
    } else if (!exported) {
      reject(
        "export",
        "its entry module does not export it",
        `Export "${id}" in the entry module's ${kind} map.`,
      );
    } else {
      const value: unknown = exports.get(id);
      if (matchesContribution(value, request, reject)) return Result.succeed(value);
    }
  }
  return failure === undefined ? Result.succeed(undefined) : Result.fail(failure);
};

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
