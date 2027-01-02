import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginLoadError, isErrnoCode } from "@lando/sdk/errors";
import { PluginManifest } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { type PluginImplementation, pluginImplementationIdentity } from "./implementation-identity.ts";
import { importPluginModule, loadPluginModules } from "./module-cache.ts";

import {
  pinPluginPackageRoot,
  pluginLoadError,
  pluginManifestError,
  resolvePluginModulePath,
} from "./plugin-module-path.ts";
import { type PluginPackageRoot, pluginManifestCandidate } from "./plugin-package-root.ts";

export interface ExternalPluginModule {
  readonly [key: string]: unknown;
}

const importRaces = new WeakSet<PluginLoadError>();
export const isPluginImplementationRace = (failure: PluginLoadError) => importRaces.has(failure);

export const loadInstalledPluginImplementation = async (
  root: PluginPackageRoot | string,
  manifest: PluginManifest,
) => {
  let startedWith: PluginImplementation | undefined;
  try {
    const packageRoot = typeof root === "string" ? await pinPluginPackageRoot(root) : root;
    return await loadPluginModules(packageRoot.canonical, async (implementation) => {
      startedWith = implementation;
      if (manifest.entry === undefined) return undefined;
      const entryPath = await resolvePluginModulePath(packageRoot, String(manifest.name), manifest.entry);
      const module = await importPluginModule(entryPath);
      if (typeof module !== "object" || module === null) return undefined;
      return Object.fromEntries(Object.entries(module));
    });
  } catch (cause) {
    const error = pluginLoadError(
      String(manifest.name),
      `Failed to import plugin ${String(manifest.name)} entry ${manifest.entry}`,
      cause,
      `Repair ${join(typeof root === "string" ? root : root.authored, manifest.entry ?? "package.json")} for plugin ${String(manifest.name)}.`,
    );
    if (startedWith === undefined) {
      if (isErrnoCode(cause, "ENOENT")) importRaces.add(error);
    } else {
      const previous = startedWith;
      const now = await pluginImplementationIdentity(previous.realpath).then(
        (implementation) => implementation.identity,
        (failure: unknown) => (isErrnoCode(failure, "ENOENT") ? null : previous.identity),
      );
      if (now !== previous.identity) importRaces.add(error);
    }
    throw error;
  }
};

const normalizeExternalContributionModules = async (
  packageRoot: PluginPackageRoot,
  manifest: PluginManifest,
): Promise<PluginManifest> => {
  const globalServices = manifest.contributes?.globalServices;
  const downloaders = manifest.contributes?.downloaders;
  const httpClients = manifest.contributes?.httpClients;
  const interactionServices = manifest.contributes?.interactionServices;
  const certificateAuthorities = manifest.contributes?.certificateAuthorities;
  const fileSyncEngines = manifest.contributes?.fileSyncEngines;
  const routerServices = manifest.contributes?.routerServices;
  const secretStores = manifest.contributes?.secretStores;
  const remoteSources = manifest.contributes?.remoteSources;
  const datasets = manifest.contributes?.datasets;
  const tunnelServices = manifest.contributes?.tunnelServices;
  const rendererPanels = manifest.contributes?.rendererPanels;
  const subscribers = manifest.subscribers;
  if (
    globalServices === undefined &&
    downloaders === undefined &&
    httpClients === undefined &&
    interactionServices === undefined &&
    certificateAuthorities === undefined &&
    fileSyncEngines === undefined &&
    routerServices === undefined &&
    secretStores === undefined &&
    remoteSources === undefined &&
    datasets === undefined &&
    tunnelServices === undefined &&
    rendererPanels === undefined &&
    subscribers === undefined
  ) {
    return manifest;
  }

  const normalizeContributionModulePath = async (modulePath: string): Promise<string> => {
    const resolved = await resolvePluginModulePath(packageRoot, String(manifest.name), modulePath);
    return pathToFileURL(resolved).href;
  };

  const normalizeManifestModulePath = async (modulePath: string, kind: string): Promise<string> => {
    try {
      return await normalizeContributionModulePath(modulePath);
    } catch (cause) {
      if (cause instanceof PluginLoadError) {
        throw pluginManifestError(
          `${kind} module path escapes the plugin package root: ${modulePath}`,
          cause,
          `Set the ${kind} module to a file inside the plugin package root.`,
        );
      }
      throw cause;
    }
  };

  if (rendererPanels !== undefined) {
    const seenIds = new Set<string>();
    for (const panel of rendererPanels) {
      if (seenIds.has(panel.id)) {
        throw pluginManifestError(
          `Duplicate rendererPanels id "${panel.id}" in plugin ${String(manifest.name)}`,
          panel.id,
          "Assign each rendererPanels contribution a unique id within the plugin.",
        );
      }
      seenIds.add(panel.id);
    }
  }

  if (subscribers !== undefined) {
    const seenSubscriberIds = new Set<string>();
    for (const subscriber of subscribers) {
      if (seenSubscriberIds.has(subscriber.id)) {
        throw pluginManifestError(
          `Duplicate subscribers id "${subscriber.id}" in plugin ${String(manifest.name)}`,
          subscriber.id,
          "Assign each subscriber a unique id within the plugin.",
        );
      }
      seenSubscriberIds.add(subscriber.id);
    }
  }

  const normalizedGlobalServices =
    globalServices === undefined
      ? undefined
      : await Promise.all(
          globalServices.map(async (contribution) => {
            if (contribution.module === undefined) return contribution;
            return { ...contribution, module: await normalizeContributionModulePath(contribution.module) };
          }),
        );
  const normalizedDownloaders =
    downloaders === undefined
      ? undefined
      : await Promise.all(
          downloaders.map(async (contribution) => {
            if (contribution.module === undefined) return contribution;
            return { ...contribution, module: await normalizeContributionModulePath(contribution.module) };
          }),
        );
  const normalizedHttpClients =
    httpClients === undefined
      ? undefined
      : await Promise.all(
          httpClients.map(async (contribution) => {
            if (contribution.module === undefined) return contribution;
            return { ...contribution, module: await normalizeContributionModulePath(contribution.module) };
          }),
        );
  const normalizedInteractionServices =
    interactionServices === undefined
      ? undefined
      : await Promise.all(
          interactionServices.map(async (contribution) => ({
            ...contribution,
            module: await normalizeContributionModulePath(contribution.module),
          })),
        );
  const normalizedCertificateAuthorities =
    certificateAuthorities === undefined
      ? undefined
      : await Promise.all(
          certificateAuthorities.map(async (contribution) => ({
            ...contribution,
            module: await normalizeManifestModulePath(contribution.module, "certificateAuthorities"),
          })),
        );
  const normalizedFileSyncEngines =
    fileSyncEngines === undefined
      ? undefined
      : await Promise.all(
          fileSyncEngines.map(async (contribution) =>
            contribution.module === undefined
              ? contribution
              : {
                  ...contribution,
                  module: await normalizeManifestModulePath(contribution.module, "fileSyncEngines"),
                },
          ),
        );
  const normalizedRouterServices =
    routerServices === undefined
      ? undefined
      : await Promise.all(
          routerServices.map(async (contribution) => ({
            ...contribution,
            module: await normalizeContributionModulePath(contribution.module),
          })),
        );
  const normalizedSecretStores =
    secretStores === undefined
      ? undefined
      : await Promise.all(
          secretStores.map(async (contribution) => ({
            ...contribution,
            module: await normalizeContributionModulePath(contribution.module),
          })),
        );
  const normalizedRemoteSources =
    remoteSources === undefined
      ? undefined
      : await Promise.all(
          remoteSources.map(async (contribution) => ({
            ...contribution,
            module: await normalizeContributionModulePath(contribution.module),
          })),
        );
  const normalizedDatasets =
    datasets === undefined
      ? undefined
      : await Promise.all(
          datasets.map(async (contribution) => ({
            ...contribution,
            module: await normalizeContributionModulePath(contribution.module),
          })),
        );
  const normalizedTunnelServices =
    tunnelServices === undefined
      ? undefined
      : await Promise.all(
          tunnelServices.map(async (contribution) => ({
            ...contribution,
            module: await normalizeContributionModulePath(contribution.module),
          })),
        );
  const normalizedRendererPanels =
    rendererPanels === undefined
      ? undefined
      : await Promise.all(
          rendererPanels.map(async (contribution) => ({
            ...contribution,
            module: await normalizeManifestModulePath(contribution.module, "rendererPanels"),
          })),
        );
  const normalizedSubscribers =
    subscribers === undefined
      ? undefined
      : await Promise.all(
          subscribers.map(async (contribution) => ({
            ...contribution,
            module: await normalizeManifestModulePath(contribution.module, "subscribers"),
          })),
        );

  return {
    ...manifest,
    ...(normalizedSubscribers === undefined ? {} : { subscribers: normalizedSubscribers }),
    contributes: {
      ...manifest.contributes,
      ...(normalizedFileSyncEngines === undefined ? {} : { fileSyncEngines: normalizedFileSyncEngines }),
      ...(normalizedGlobalServices === undefined ? {} : { globalServices: normalizedGlobalServices }),
      ...(normalizedDownloaders === undefined ? {} : { downloaders: normalizedDownloaders }),
      ...(normalizedHttpClients === undefined ? {} : { httpClients: normalizedHttpClients }),
      ...(normalizedInteractionServices === undefined
        ? {}
        : { interactionServices: normalizedInteractionServices }),
      ...(normalizedCertificateAuthorities === undefined
        ? {}
        : { certificateAuthorities: normalizedCertificateAuthorities }),
      ...(normalizedRouterServices === undefined ? {} : { routerServices: normalizedRouterServices }),
      ...(normalizedSecretStores === undefined ? {} : { secretStores: normalizedSecretStores }),
      ...(normalizedRemoteSources === undefined ? {} : { remoteSources: normalizedRemoteSources }),
      ...(normalizedDatasets === undefined ? {} : { datasets: normalizedDatasets }),
      ...(normalizedTunnelServices === undefined ? {} : { tunnelServices: normalizedTunnelServices }),
      ...(normalizedRendererPanels === undefined ? {} : { rendererPanels: normalizedRendererPanels }),
    },
  };
};

const pluginPackageJsonError = (packageJsonPath: string, cause: unknown) =>
  pluginManifestError(
    `Plugin package.json is invalid: ${packageJsonPath}`,
    cause,
    `Make ${packageJsonPath} readable and fix its JSON syntax.`,
  );

/** The manifest in the text of a package.json. Its module paths are still as written. */
export const parseInstalledPluginManifest = (text: string, packageJsonPath: string): PluginManifest => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw pluginPackageJsonError(packageJsonPath, cause);
  }
  const candidate = pluginManifestCandidate(parsed);
  const decoded = Schema.decodeUnknownResult(PluginManifest)(candidate, { onExcessProperty: "error" });
  if (Result.isFailure(decoded)) {
    throw pluginManifestError(
      `Plugin manifest validation failed: ${packageJsonPath}`,
      decoded.failure,
      `Correct the reported manifest fields in ${packageJsonPath}.`,
    );
  }
  return decoded.success;
};

export const loadInstalledPluginManifest = async (
  root: string | PluginPackageRoot,
): Promise<PluginManifest> => {
  const packageRoot = typeof root === "string" ? await pinPluginPackageRoot(root) : root;
  const packageJsonPath = join(packageRoot.canonical, "package.json");
  const text = await readFile(packageJsonPath, "utf8").catch((cause: unknown) => {
    throw pluginPackageJsonError(packageJsonPath, cause);
  });
  return normalizeExternalContributionModules(
    packageRoot,
    parseInstalledPluginManifest(text, packageJsonPath),
  );
};

export const loadInstalledPlugin = async (
  packageRootInput: string,
): Promise<{ readonly manifest: PluginManifest; readonly module?: ExternalPluginModule }> => {
  const packageRoot = await pinPluginPackageRoot(packageRootInput);
  const manifest = await loadInstalledPluginManifest(packageRoot);
  const { value: module } = await loadInstalledPluginImplementation(packageRoot, manifest);
  return { manifest, ...(module === undefined ? {} : { module }) };
};
