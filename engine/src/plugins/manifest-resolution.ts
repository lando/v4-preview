import { findAppRoot } from "@lando/landofile/discovery";
import { canonicalJson } from "@lando/sdk/digest";
import { Context, Effect } from "effect";
import { loadInstalledPluginManifest } from "./installed-plugin-loader.ts";
import { type InstalledPluginRegistryFailure, inspectInstalledPluginRegistry } from "./installed-registry.ts";
import {
  CatalogDiagnostics,
  type PluginManifestEntry,
  type PluginManifestSource,
  selectPluginManifests,
} from "./manifest-selection.ts";
import { pinPluginPackageRoot } from "./plugin-module-path.ts";
import { projectPluginDiagnostics, readProjectPlugins } from "./project-plugins.ts";

export interface ManifestResolutionInput {
  readonly bundled: readonly PluginManifestEntry[];
  readonly explicit?: readonly PluginManifestEntry[];
  readonly directories: readonly {
    readonly source: Exclude<PluginManifestSource, "app">;
    readonly path: string;
  }[];
  /** Selects the plugins of the app that this directory is in, as far as the user approved them. */
  readonly cwd?: string;
  /** Selects the plugins of the app with exactly this root. */
  readonly appRoot?: string | undefined;
  readonly disable?: readonly string[];
}

const inspectPluginManifests = Effect.fnUntraced(function* (input: ManifestResolutionInput) {
  const appRoot = input.appRoot ?? (input.cwd === undefined ? undefined : yield* findAppRoot(input.cwd));
  const disabled = new Set(input.disable ?? []);
  const sources: PluginManifestEntry[][] = [[...input.bundled]];
  const diagnostics = new CatalogDiagnostics();
  const matchedDisables = new Set<string>();
  let manifestFailed = false;
  const reportFailures = (
    source: PluginManifestSource,
    failures: readonly InstalledPluginRegistryFailure[],
  ) => {
    for (const failure of failures) {
      if (!failure.wholeRegistry && disabled.has(failure.pluginId)) {
        matchedDisables.add(failure.pluginId);
        continue;
      }
      diagnostics.push({
        _tag: "PluginManifestError",
        message: `Invalid plugin registry metadata for ${failure.pluginId}: ${String(failure.cause)}`,
        remediation: "Repair the installed plugin registry metadata.",
        loser: { pluginName: failure.pluginId, source },
      });
    }
  };
  const reportUnusable = (source: PluginManifestSource, name: string, cause: unknown) => {
    manifestFailed = true;
    diagnostics.push({
      _tag: "PluginManifestError",
      message: `Cannot read plugin ${name}: ${String(cause)}`,
      remediation: "Repair the plugin manifest or reinstall the plugin.",
      loser: { pluginName: name, source },
    });
  };
  for (const directory of input.directories) {
    const inspection = yield* Effect.promise(() => inspectInstalledPluginRegistry(directory.path));
    reportFailures(directory.source, inspection.failures);
    const plugins: PluginManifestEntry[] = [];
    const load = (path: string) =>
      Effect.result(
        Effect.tryPromise({
          try: async () => {
            // Pin the package used to read the manifest and later import its implementation.
            const packageRoot = await pinPluginPackageRoot(path);
            const manifest = await loadInstalledPluginManifest(packageRoot);
            return { manifest, source: directory.source, packageRoot };
          },
          catch: (cause) => cause,
        }),
      );
    for (const entry of Object.values(inspection.registry)) {
      if (disabled.has(entry.name)) {
        matchedDisables.add(entry.name);
        continue;
      }
      const result = yield* load(entry.path);
      if (result._tag === "Success") plugins.push(result.success);
      else reportUnusable(directory.source, entry.name, result.failure);
    }
    sources.push(plugins);
  }
  const names = (plugins: readonly PluginManifestEntry[] = []) =>
    new Set<string>(plugins.map(({ manifest }) => manifest.name));
  const project =
    appRoot === undefined
      ? undefined
      : yield* readProjectPlugins({
          appRoot,
          bundled: names(input.bundled),
          disabled,
          supplied: names(input.explicit),
        });
  const projectPlugins = project?.selection;
  if (project !== undefined) {
    reportFailures("app", project.failures);
    for (const name of project.matchedDisables) matchedDisables.add(name);
    for (const { name, cause } of projectPlugins?.unusable ?? []) reportUnusable("app", name, cause);
    sources.push([...(projectPlugins?.approved ?? [])]);
  }
  sources.push([...(input.explicit ?? [])]);
  // Installed entries can be filtered by registry name before reading the manifest.
  // Include names from the remaining manifests (including bundled and explicit plugins).
  if (disabled.size > 0) {
    for (const source of sources) {
      for (const { manifest } of source) if (disabled.has(manifest.name)) matchedDisables.add(manifest.name);
    }
  }
  const selected = selectPluginManifests(sources, input.disable);
  const globalPlugins = selectPluginManifests(
    sources.map((source) => source.filter((plugin) => plugin.source !== "app")),
    input.disable,
  ).plugins;
  diagnostics.append(selected);
  for (const diagnostic of projectPluginDiagnostics(projectPlugins)) diagnostics.push(diagnostic);
  return {
    ...selected,
    projectPlugins,
    globalPlugins,
    matchedDisables,
    manifestFailed,
    ...diagnostics,
  };
});

export const resolvePluginManifests = Effect.fnUntraced(function* (input: ManifestResolutionInput) {
  const refresh = () => inspectPluginManifests(input);
  const selection = yield* refresh();
  // A manifest that failed to load may belong to a plugin that was just removed or replaced.
  return { ...(selection.manifestFailed ? yield* refresh() : selection), refresh };
});

export type ResolvedPluginManifests = Effect.Success<ReturnType<typeof resolvePluginManifests>>;

/** Selection order matters: when different plugins provide the same command, the first one wins. */
export const samePluginSelection = (
  loaded: ResolvedPluginManifests["plugins"],
  candidate: ResolvedPluginManifests["plugins"],
): boolean =>
  loaded.length === candidate.length &&
  loaded.every(({ source, packageRoot, manifest }, index) => {
    const other = candidate[index];
    return (
      other !== undefined &&
      source === other.source &&
      packageRoot?.canonical === other.packageRoot?.canonical &&
      canonicalJson(manifest) === canonicalJson(other.manifest)
    );
  });

export class PluginManifestResolution extends Context.Service<
  PluginManifestResolution,
  ResolvedPluginManifests
>()("@lando/engine/PluginManifestResolution") {}
