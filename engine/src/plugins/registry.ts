import { join } from "node:path";
import { findAppRoot } from "@lando/landofile/discovery";
import { makeLandoPaths } from "@lando/paths";
import type { ConfigError } from "@lando/sdk/errors";
import { PluginLoadError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { ConfigService, Logger, PluginRegistry } from "@lando/sdk/services";
import { Context, Effect, Layer, Result } from "effect";
import { bundledPluginModules } from "../composition.ts";
import { resolveUserDataRoot, withConfigRootResolution } from "../config/roots.ts";
import { composeExtendedServiceType } from "../services/extends.ts";
import { type LoadedPluginContribution, PluginContributionGraph } from "./contribution-graph.ts";
import { GlobalPluginManifests } from "./global-manifests.ts";
import { type PluginCapabilityIndex, makePluginCapabilityIndex } from "./module-set.ts";
import {
  type DiscoveredPlugin,
  discoverInstalledPlugins,
  findExternalContribution,
  mergeDiscoveredPlugins,
  systemPluginsFromModules,
} from "./plugin-discovery.ts";

interface PluginRegistryDiscoveryOptions {
  readonly bundled?: boolean;
  readonly user?: boolean;
  readonly app?: boolean;
  readonly disable?: ReadonlyArray<string>;
}

interface PluginRegistryServices {
  readonly registry: Context.Service.Shape<typeof PluginRegistry>;
  readonly globalManifests: Context.Service.Shape<typeof GlobalPluginManifests>;
}

interface PluginRegistryInput {
  readonly discovery: PluginRegistryDiscoveryOptions;
  readonly bundledPlugins: ReadonlyArray<DiscoveredPlugin>;
  readonly capabilities: PluginCapabilityIndex;
  readonly staticPlugins?: ReadonlyArray<LoadedPluginContribution>;
  readonly staticGlobalPlugins?: ReadonlyArray<DiscoveredPlugin>;
  readonly fallbackUserDataRoot?: string;
}

const serviceFeatureMissing = (id: string, requestedBy: string) =>
  new PluginLoadError({
    message: `Service feature ${id} requested by service type ${requestedBy} is not registered.`,
    pluginName: "@lando/core",
    remediation: `Install or enable a plugin that contributes service feature ${id}, or correct the feature ID in service type ${requestedBy}.`,
    cause: { kind: "serviceFeatures", id, requestedBy },
  });

const makePluginRegistry = (
  configService: Context.Service.Shape<typeof ConfigService> | undefined,
  logger: Context.Service.Shape<typeof Logger> | undefined,
  input: PluginRegistryInput,
): PluginRegistryServices => {
  const { capabilities, discovery } = input;
  const disabled = new Set(discovery.disable ?? []);
  const staticPlugins = input.staticPlugins;
  const discoverGlobalPlugins = Effect.gen(function* () {
    if (input.staticGlobalPlugins !== undefined) return input.staticGlobalPlugins;
    const userDataRoot =
      configService === undefined ? input.fallbackUserDataRoot : yield* configService.get("userDataRoot");
    const userPlugins =
      discovery.user === false || userDataRoot === undefined
        ? []
        : yield* discoverInstalledPlugins("user", makeLandoPaths({ userDataRoot }).pluginsDir, logger);
    return yield* mergeDiscoveredPlugins([input.bundledPlugins, userPlugins], logger);
  });
  const discoverPlugins = Effect.gen(function* () {
    if (staticPlugins !== undefined) return staticPlugins;
    const globalPlugins = yield* discoverGlobalPlugins;
    const appRoot = discovery.app === false ? undefined : yield* findAppRoot();
    const appPlugins =
      appRoot === undefined
        ? []
        : yield* discoverInstalledPlugins("app", join(appRoot, ".lando", "plugins"), logger);
    const manifests = yield* mergeDiscoveredPlugins([globalPlugins, appPlugins], logger);
    return manifests.filter((plugin) => !disabled.has(plugin.manifest.name));
  });
  const discover = discoverPlugins.pipe(Effect.map((plugins) => plugins.map((plugin) => plugin.manifest)));
  const discoverGlobal = discoverGlobalPlugins.pipe(
    Effect.map((plugins) =>
      plugins.filter((plugin) => !disabled.has(plugin.manifest.name)).map((plugin) => plugin.manifest),
    ),
  );

  const registry: Context.Service.Shape<typeof PluginRegistry> = PluginRegistry.of({
    declaredProviderCapabilities: (id, platform) =>
      capabilities.runtimeProviders.get(id)?.declaredCapabilities?.(platform, process.arch),
    list: discover,
    load: Effect.fn("PluginRegistry.load")(function* (name) {
      const manifests = yield* discover;
      const manifest = manifests.find((plugin) => plugin.name === name);

      if (manifest !== undefined) {
        return manifest;
      }

      return yield* Effect.fail(
        new PluginLoadError({
          message: `Plugin ${name} is not registered.`,
          pluginName: name,
          remediation: `Install or enable plugin ${name}, then retry.`,
        }),
      );
    }),
    loadServiceType: Effect.fn("PluginRegistry.loadServiceType")(function* (id) {
      const bundledServiceType = capabilities.serviceTypes.get(id);
      if (bundledServiceType !== undefined) {
        return yield* composeExtendedServiceType(bundledServiceType, (parentId) =>
          capabilities.serviceTypes.get(parentId),
        );
      }

      const plugins = yield* discoverPlugins;
      const externalType = findExternalContribution(plugins, { kind: "serviceTypes", id });
      if (Result.isFailure(externalType)) return yield* Effect.fail(externalType.failure);
      if (externalType.success !== undefined) {
        let parentFailure: PluginLoadError | undefined;
        return yield* composeExtendedServiceType(externalType.success.definition, (parentId) => {
          const bundledParent = capabilities.serviceTypes.get(parentId);
          if (bundledParent !== undefined) return bundledParent;
          const parent = findExternalContribution(plugins, { kind: "serviceTypes", id: parentId });
          if (Result.isFailure(parent)) {
            parentFailure = parent.failure;
            return undefined;
          }
          return parent.success?.definition;
        }).pipe(Effect.catch((error) => Effect.fail(parentFailure ?? error)));
      }

      return yield* Effect.fail(
        new PluginLoadError({
          message: `Service type ${id} is not registered.`,
          pluginName: "@lando/core",
          remediation: `Install a plugin that contributes service type ${id}, or correct the type: field in the Landofile.`,
        }),
      );
    }),
    loadServiceFeature: Effect.fn("PluginRegistry.loadServiceFeature")(function* (id, requestedBy) {
      if (discovery.bundled !== false) {
        const serviceFeature = capabilities.serviceFeatures.get(id);
        if (serviceFeature !== undefined) return serviceFeature;
      }

      const plugins = yield* discoverPlugins;
      const serviceFeature = findExternalContribution(plugins, { kind: "serviceFeatures", id });
      if (Result.isFailure(serviceFeature)) return yield* Effect.fail(serviceFeature.failure);
      if (serviceFeature.success !== undefined) return serviceFeature.success;

      return yield* Effect.fail(serviceFeatureMissing(id, requestedBy));
    }),
    loadAppFeature: Effect.fn("PluginRegistry.loadAppFeature")(function* (id) {
      if (discovery.bundled !== false) {
        const appFeature = capabilities.appFeatures.get(id);
        if (appFeature !== undefined) {
          if (
            appFeature.definition.activatedBy === undefined &&
            appFeature.definition.selectors === undefined
          ) {
            return yield* Effect.fail(
              new PluginLoadError({
                message: `App feature ${id} declares neither activatedBy nor selectors.`,
                pluginName: appFeature.pluginId,
                remediation: `Declare activatedBy or selectors on app feature ${id}.`,
              }),
            );
          }
          return appFeature;
        }
      }

      const plugins = yield* discoverPlugins;
      const appFeature = findExternalContribution(plugins, { kind: "appFeatures", id });
      if (Result.isFailure(appFeature)) return yield* Effect.fail(appFeature.failure);
      if (appFeature.success !== undefined) return appFeature.success;

      return yield* Effect.fail(
        new PluginLoadError({
          message: `App feature ${id} is not registered.`,
          pluginName: "@lando/core",
          remediation: `Install a plugin that contributes app feature ${id}, or remove it from the Landofile.`,
        }),
      );
    }),
  });
  return { registry, globalManifests: { list: discoverGlobal } };
};

export { PluginRegistry };

export function layerWith(
  discovery: PluginRegistryDiscoveryOptions & { readonly user: false },
  modules?: ReadonlyArray<LandoPluginModule>,
): Layer.Layer<PluginRegistry | GlobalPluginManifests>;
export function layerWith(
  discovery?: PluginRegistryDiscoveryOptions,
  modules?: ReadonlyArray<LandoPluginModule>,
): Layer.Layer<PluginRegistry | GlobalPluginManifests, ConfigError>;
export function layerWith(
  discovery: PluginRegistryDiscoveryOptions = {},
  modules: ReadonlyArray<LandoPluginModule> = bundledPluginModules(),
) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const configService = yield* Effect.serviceOption(ConfigService);
      const logger = yield* Effect.serviceOption(Logger);
      const graph = yield* Effect.serviceOption(PluginContributionGraph);
      const fallbackUserDataRoot =
        configService._tag === "None" && graph._tag === "None" && discovery.user !== false
          ? yield* withConfigRootResolution(resolveUserDataRoot)
          : undefined;
      const staticPlugins = graph._tag === "Some" ? graph.value.plugins : undefined;
      let enabledModules: ReadonlyArray<LandoPluginModule>;
      if (staticPlugins !== undefined) {
        enabledModules = staticPlugins.flatMap((plugin) =>
          plugin.source === "bundled" && plugin.entry !== undefined ? [plugin.entry] : [],
        );
      } else if (discovery.bundled === false) {
        enabledModules = [];
      } else {
        enabledModules = modules.filter(
          (module) => !(discovery.disable ?? []).includes(module.manifest.name),
        );
      }
      const capabilities = yield* Result.match(makePluginCapabilityIndex(enabledModules), {
        onFailure: (error) => Effect.fail(error),
        onSuccess: (index) => Effect.succeed(index),
      }).pipe(Effect.orDie);
      const services = makePluginRegistry(
        configService._tag === "Some" ? configService.value : undefined,
        logger._tag === "Some" ? logger.value : undefined,
        {
          discovery,
          bundledPlugins: systemPluginsFromModules(enabledModules),
          capabilities,
          ...(fallbackUserDataRoot === undefined ? {} : { fallbackUserDataRoot }),
          ...(staticPlugins === undefined ? {} : { staticPlugins }),
          ...(graph._tag === "Some" ? { staticGlobalPlugins: graph.value.globalPlugins } : {}),
        },
      );
      return Context.make(PluginRegistry, services.registry).pipe(
        Context.add(GlobalPluginManifests, services.globalManifests),
      );
    }),
  );
}

export const layer = Layer.suspend(() => layerWith());
