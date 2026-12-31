import { join } from "node:path";
import { findAppRoot } from "@lando/landofile/discovery";
import { canonicalJson } from "@lando/sdk/digest";
import { Context, Effect } from "effect";
import { loadInstalledPluginManifest } from "./installed-plugin-loader.ts";
import { type InstalledPluginRegistry, inspectInstalledPluginRegistry } from "./installed-registry.ts";
import {
  CatalogDiagnostics,
  type PluginManifestEntry,
  type PluginManifestSource,
  selectPluginManifests,
} from "./manifest-selection.ts";
import { pinPluginPackageRoot } from "./plugin-module-path.ts";

export interface ManifestResolutionInput {
  readonly bundled: readonly PluginManifestEntry[];
  readonly explicit?: readonly PluginManifestEntry[];
  readonly directories: readonly { readonly source: PluginManifestSource; readonly path: string }[];
  readonly cwd?: string;
  readonly disable?: readonly string[];
}

const inspectPluginManifests = Effect.fnUntraced(function* (input: ManifestResolutionInput) {
  const directories = [...input.directories];
  const appRoot = input.cwd === undefined ? undefined : yield* findAppRoot(input.cwd);
  if (appRoot !== undefined) directories.push({ source: "app", path: join(appRoot, ".lando", "plugins") });
  const disabled = new Set(input.disable ?? []);
  const sources: PluginManifestEntry[][] = [[...input.bundled]];
  const diagnostics = new CatalogDiagnostics();
  const matchedDisables = new Set<string>();
  // Preserve the registration behind an owner decision for metadata-only readers.
  // Keeping the decoded rows avoids rereading package manifests during inspection.
  const registries: Array<{
    readonly source: PluginManifestSource;
    readonly path: string;
    readonly entries: InstalledPluginRegistry;
  }> = [];
  let manifestFailed = false;
  for (const directory of directories) {
    const inspection = yield* Effect.promise(() => inspectInstalledPluginRegistry(directory.path));
    registries.push({ ...directory, entries: inspection.registry });
    for (const failure of inspection.failures) {
      if (!failure.wholeRegistry && disabled.has(failure.pluginId)) {
        matchedDisables.add(failure.pluginId);
        continue;
      }
      diagnostics.push({
        _tag: "PluginManifestError",
        message: `Invalid plugin registry metadata for ${failure.pluginId}: ${String(failure.cause)}`,
        remediation: "Repair the installed plugin registry metadata.",
        loser: { pluginName: failure.pluginId, source: directory.source },
      });
    }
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
      else {
        manifestFailed = true;
        diagnostics.push({
          _tag: "PluginManifestError",
          message: `Cannot read plugin ${entry.name}: ${String(result.failure)}`,
          remediation: "Repair the plugin manifest or reinstall the plugin.",
          loser: { pluginName: entry.name, source: directory.source },
        });
      }
    }
    sources.push(plugins);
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
  return {
    ...selected,
    globalPlugins,
    matchedDisables,
    manifestFailed,
    registries,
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
