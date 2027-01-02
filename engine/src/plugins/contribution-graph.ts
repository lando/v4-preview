import { mapFailures } from "@lando/sdk/command-result";
import {
  LandoRuntimeBootstrapError,
  PluginDescriptorMismatchError,
  PluginLoadError,
} from "@lando/sdk/errors";
import type {
  CertificateAuthorityContribution as CertificateAuthorityFactory,
  ExecutableCommandLoader,
  LandoPluginModule,
} from "@lando/sdk/plugins";
import {
  type CertificateAuthorityContribution,
  PluginManifest,
  type ResolvedPluginInput,
} from "@lando/sdk/schema";
import { CertificateAuthority, PathsService } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, Result, Schema, Scope } from "effect";

import { bundledPluginModules } from "../composition.ts";
import { AppPluginRoot, resolveAtPinnedApp } from "./app-plugin-root.ts";
import { resolveGraphCommands } from "./command-contributions.ts";
import type { PluginImplementation } from "./implementation-identity.ts";
import { isPluginImplementationRace, loadInstalledPluginImplementation } from "./installed-plugin-loader.ts";

export { pluginCommandCandidates } from "./command-contributions.ts";

import {
  PluginManifestResolution,
  type ResolvedPluginManifests,
  resolvePluginManifests,
  samePluginSelection,
} from "./manifest-resolution.ts";
import { CatalogDiagnostics, type ManifestDiagnostic, selectPluginManifests } from "./manifest-selection.ts";
import { type PluginCapabilityIndexError, makePluginCapabilityIndex } from "./module-set.ts";
import { type DiscoveredPlugin, systemPluginsFromModules } from "./plugin-discovery.ts";
import type { PluginPackageRoot } from "./plugin-package-root.ts";
import { pluginSelectionDirectories } from "./selection.ts";

export type PluginContributionSource = "bundled" | "system" | "user" | "app" | "explicit";

export interface LoadedPluginContribution extends DiscoveredPlugin {
  readonly source: PluginContributionSource;
  readonly entry?: LandoPluginModule;
  readonly packageRoot?: PluginPackageRoot;
  readonly implementation?: PluginImplementation;
  readonly implementationStable?: boolean;
}

export type CertificateAuthorityAcquisition =
  | { readonly kind: "service"; readonly service: Context.Service.Shape<typeof CertificateAuthority> }
  | { readonly kind: "contribution"; readonly contribution: CertificateAuthorityFactory }
  | { readonly kind: "module"; readonly module: string };

export interface GraphCertificateAuthorityCandidate {
  readonly id: string;
  readonly pluginName: string;
  readonly source: string;
  readonly defaultFor?: CertificateAuthorityContribution["defaultFor"];
  readonly acquisition: CertificateAuthorityAcquisition;
}

export interface GraphCommandCandidate {
  readonly id: string;
  readonly pluginName: string;
  readonly source: PluginContributionSource;
  readonly load: ExecutableCommandLoader;
  readonly descriptor: import("@lando/sdk/schema").CommandContribution;
  /** After `load`: the installed files its code came from, or undefined when none or they changed while loading. */
  readonly loadedImplementation?: () => Promise<PluginImplementation | undefined>;
}

export interface PluginContributionGraphShape {
  readonly diagnostics?: readonly ManifestDiagnostic[];
  readonly diagnosticsTruncated?: boolean;
  readonly matchedDisables?: ReadonlySet<string>;
  readonly plugins: ReadonlyArray<LoadedPluginContribution>;
  readonly globalPlugins: ReadonlyArray<LoadedPluginContribution>;
  readonly certificateAuthorities: ReadonlyArray<GraphCertificateAuthorityCandidate>;
  readonly commands: ReadonlyArray<GraphCommandCandidate>;
  readonly hostContext: Context.Context<never>;
  /** Present only for runtime graphs with app-local discovery enabled. Never imports candidate plugins. */
  readonly matchesAppPluginSelection?: (appRoot: string) => Effect.Effect<boolean>;
}

/**
 * Implementation coordinates of the plugins this graph imported, for keying persisted plans, and
 * whether a plan built from them may be cached: a plugin that failed to load or whose code changed
 * while it loaded makes the loaded implementation unknowable.
 */
export const loadedPluginImplementations = (graph: PluginContributionGraphShape | undefined) => {
  const plugins = graph === undefined ? [] : [...graph.plugins, ...graph.globalPlugins];
  return {
    coordinates: plugins.flatMap(({ manifest, source, implementation }) =>
      implementation === undefined
        ? []
        : [
            {
              name: String(manifest.name),
              source,
              realpath: implementation.realpath,
              identity: implementation.identity,
            },
          ],
    ),
    cacheable: plugins.every(
      (plugin) => plugin.loadFailure === undefined && plugin.implementationStable !== false,
    ),
  };
};

export class PluginContributionGraph extends Context.Service<
  PluginContributionGraph,
  PluginContributionGraphShape
>()("@lando/engine/PluginContributionGraph") {
  static readonly layer = <R>(
    policy: PluginContributionGraphPolicy<R>,
    modules: ReadonlyArray<LandoPluginModule> = bundledPluginModules(),
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const paths = yield* PathsService;
        const resolutionOption = yield* Effect.serviceOption(PluginManifestResolution);
        const scope = yield* Scope.Scope;
        let rawContext = Context.empty();
        const rawCandidates: GraphCertificateAuthorityCandidate[] = [];
        for (const [index, layer] of policy.layers.entries()) {
          const context = yield* Layer.buildWithScope(layer, scope).pipe(
            mapFailures((cause) => bootstrapFailure(`Failed to build plugins.layers[${index}].`, cause)),
          );
          const authority = Context.getOption(context, CertificateAuthority);
          if (Option.isSome(authority)) {
            rawCandidates.push({
              id: authority.value.id,
              pluginName: `plugins.layers[${index}]`,
              source: `plugins.layers[${index}]`,
              acquisition: { kind: "service", service: authority.value },
            });
          }
          rawContext = Context.merge(rawContext, Context.omit(CertificateAuthority)(context));
        }

        const bundled = policy.discovery.bundled
          ? systemPluginsFromModules(modules).map((plugin, index) => ({
              ...plugin,
              ...(modules[index] === undefined ? {} : { entry: modules[index] }),
            }))
          : [];
        const diagnostics = new CatalogDiagnostics();
        const explicit = policy.manifests.map(
          (input): LoadedPluginContribution =>
            Result.match(validateResolvedPlugin(input), {
              onFailure: (cause) => {
                diagnostics.push({
                  _tag: cause._tag,
                  message: cause.message,
                  remediation: cause.remediation,
                  loser: { pluginName: String(input.manifest.name), source: "explicit" },
                });
                return { manifest: input.manifest, source: "explicit" };
              },
              onSuccess: (plugin) => plugin,
            }),
        );
        const suppliedResolution = Option.isSome(resolutionOption)
          ? resolutionOption
          : Context.getOption(rawContext, PluginManifestResolution);
        const appScope = Context.getOption(rawContext, AppPluginRoot);
        const discoverAppPlugins = policy.externalImports && policy.discovery.app;
        const resolveSelection = ({
          appRoot,
          cwd,
        }: {
          readonly appRoot?: string | undefined;
          readonly cwd?: string;
        }) =>
          resolvePluginManifests({
            bundled,
            explicit,
            directories: pluginSelectionDirectories(policy, paths, appRoot),
            ...(cwd === undefined ? {} : { cwd }),
            disable: policy.discovery.disable,
          });
        const resolveAt = (cwd: string) => resolveSelection(discoverAppPlugins ? { cwd } : {});
        const pinnedSelection = Option.map(appScope, (scope) =>
          resolveAtPinnedApp(scope, (appRoot) => resolveSelection({ appRoot })),
        );
        let selected = Option.isSome(pinnedSelection)
          ? yield* pinnedSelection.value
          : Option.isSome(suppliedResolution)
            ? suppliedResolution.value
            : yield* resolveAt(policy.cwd);
        const loadPlugins = (selection: Pick<ResolvedPluginManifests, "plugins" | "globalPlugins">) =>
          Effect.forEach(
            [
              ...selection.plugins,
              ...selection.globalPlugins.filter((plugin) => !selection.plugins.includes(plugin)),
            ],
            (plugin): Effect.Effect<LoadedPluginContribution> => {
              const loaded = [...explicit, ...bundled].find(
                (entry) => entry.source === plugin.source && entry.manifest.name === plugin.manifest.name,
              );
              if (loaded !== undefined) return Effect.succeed({ ...loaded, manifest: plugin.manifest });
              const packageRoot = plugin.packageRoot;
              if (packageRoot === undefined) return Effect.succeed(plugin);
              return Effect.tryPromise({
                try: async (): Promise<LoadedPluginContribution> => {
                  const imported = await loadInstalledPluginImplementation(packageRoot, plugin.manifest);
                  return {
                    ...plugin,
                    implementation: imported.implementation,
                    implementationStable: imported.stable,
                    ...(imported.value === undefined ? {} : { module: imported.value }),
                  };
                },
                catch: (cause) =>
                  cause instanceof PluginLoadError
                    ? cause
                    : new PluginLoadError({
                        message: `Failed to load plugin ${String(plugin.manifest.name)}: ${String(cause)}`,
                        pluginName: String(plugin.manifest.name),
                        remediation: "Repair the plugin entry.",
                      }),
              }).pipe(Effect.catch((loadFailure) => Effect.succeed({ ...plugin, loadFailure })));
            },
          );
        let loadedPlugins = yield* loadPlugins(selected);
        if (loadedPlugins.some((plugin) => plugin.loadFailure !== undefined)) {
          const refreshed = yield* Option.getOrElse(pinnedSelection, selected.refresh);
          if (
            !samePluginSelection(selected.plugins, refreshed.plugins) ||
            !samePluginSelection(selected.globalPlugins, refreshed.globalPlugins) ||
            loadedPlugins.some(
              ({ loadFailure }) => loadFailure !== undefined && isPluginImplementationRace(loadFailure),
            )
          ) {
            selected = { ...selected, ...refreshed };
            loadedPlugins = yield* loadPlugins(selected);
          }
        }
        diagnostics.append(selected);
        for (const { manifest, source, loadFailure } of loadedPlugins) {
          if (loadFailure === undefined) continue;
          diagnostics.push({
            _tag: loadFailure._tag,
            message: loadFailure.message,
            remediation: loadFailure.remediation,
            loser: { pluginName: String(manifest.name), source },
          });
        }
        const merged = loadedPlugins.filter((plugin) =>
          selected.plugins.some((entry) => entry.manifest === plugin.manifest),
        );
        const globalPlugins = loadedPlugins.filter((plugin) =>
          selected.globalPlugins.some((entry) => entry.manifest === plugin.manifest),
        );
        const resolvedCommands = resolveGraphCommands(merged, selected.commands);
        diagnostics.append(resolvedCommands);
        const graph: PluginContributionGraphShape = {
          plugins: merged,
          globalPlugins,
          certificateAuthorities: [...rawCandidates, ...pluginCertificateAuthorities(merged)],
          commands: resolvedCommands.commands,
          matchedDisables: selected.matchedDisables,
          ...diagnostics,
          hostContext: rawContext,
          ...(discoverAppPlugins
            ? {
                matchesAppPluginSelection: (appRoot) =>
                  resolveSelection({ appRoot }).pipe(
                    Effect.map((candidate) => samePluginSelection(selected.plugins, candidate.plugins)),
                  ),
              }
            : {}),
        };
        return PluginContributionGraph.of(graph);
      }),
    ).pipe(
      Layer.flatMap((context) =>
        Layer.succeedContext(
          Context.merge(Context.get(context, PluginContributionGraph).hostContext, context),
        ),
      ),
    );
}

/** Command ids the installed plugins register, or undefined where no plugins are loaded. */
export const installedPluginCommands = Effect.map(
  Effect.serviceOption(PluginContributionGraph),
  Option.match({
    onNone: (): ReadonlySet<string> | undefined => undefined,
    onSome: ({ commands }) => new Set(commands.map(({ id }) => id)),
  }),
);

export interface PluginContributionGraphPolicy<R = unknown> {
  readonly layers: ReadonlyArray<Layer.Layer<never, unknown, R>>;
  readonly manifests: ReadonlyArray<ResolvedPluginInput>;
  readonly discovery: {
    readonly bundled: boolean;
    readonly system: boolean;
    readonly user: boolean;
    readonly app: boolean;
    readonly disable: ReadonlyArray<string>;
  };
  readonly externalImports: boolean;
  readonly cwd: string;
}

export const mergeLoadedPluginSources = (
  sources: ReadonlyArray<ReadonlyArray<LoadedPluginContribution>>,
  disable: ReadonlyArray<string>,
): ReadonlyArray<LoadedPluginContribution> => {
  return selectPluginManifests(sources, disable).plugins;
};

const validateResolvedPlugin = (
  input: ResolvedPluginInput,
): Result.Result<LoadedPluginContribution, PluginCapabilityIndexError> => {
  const isModule = (entry: unknown): entry is LandoPluginModule =>
    typeof entry === "object" &&
    entry !== null &&
    "name" in entry &&
    typeof entry.name === "string" &&
    "manifest" in entry &&
    Schema.is(PluginManifest)(entry.manifest) &&
    (!("certificateAuthorities" in entry) || entry.certificateAuthorities instanceof Map);
  const entry = input.entry;
  if (!isModule(entry)) {
    return Result.fail(
      new PluginDescriptorMismatchError({
        pluginName: input.manifest.name,
        kind: "identity",
        declared: [input.manifest.name],
        provided: [],
        message: "Expected an already-loaded LandoPluginModule object.",
        remediation: "Provide a loaded plugin descriptor alongside its resolved manifest.",
      }),
    );
  }
  if (input.manifest.name !== entry.name || entry.manifest.name !== input.manifest.name) {
    return Result.fail(
      new PluginDescriptorMismatchError({
        pluginName: entry.name,
        kind: "identity",
        declared: [input.manifest.name],
        provided: [entry.name, entry.manifest.name],
        message: "Pre-resolved plugin manifest and descriptor identities disagree.",
        remediation: "Use the same plugin name in the resolved manifest and LandoPluginModule descriptor.",
      }),
    );
  }
  return Result.map(makePluginCapabilityIndex([entry]), () => ({
    source: "explicit" as const,
    manifest: input.manifest,
    entry,
    module: entry,
  }));
};

/**
 * The authorities every app on the host shares: the host-injected ones, then those the global
 * selection's plugins contribute, never the winners an app's own plugins displace.
 */
export const globalCertificateAuthorities = (
  graph: Pick<PluginContributionGraphShape, "certificateAuthorities" | "globalPlugins">,
): ReadonlyArray<GraphCertificateAuthorityCandidate> => [
  ...graph.certificateAuthorities.filter(({ acquisition }) => acquisition.kind === "service"),
  ...pluginCertificateAuthorities(graph.globalPlugins),
];

export const pluginCertificateAuthorities = (
  plugins: ReadonlyArray<LoadedPluginContribution>,
): ReadonlyArray<GraphCertificateAuthorityCandidate> =>
  plugins.flatMap((plugin) =>
    (plugin.manifest.contributes?.certificateAuthorities ?? []).map((contribution) => {
      const factory = plugin.entry?.certificateAuthorities?.get(contribution.id);
      const acquisition: CertificateAuthorityAcquisition =
        factory === undefined
          ? { kind: "module", module: contribution.module }
          : { kind: "contribution", contribution: factory };
      return {
        id: contribution.id,
        pluginName: plugin.manifest.name,
        source: plugin.source,
        ...(contribution.defaultFor === undefined ? {} : { defaultFor: contribution.defaultFor }),
        acquisition,
      };
    }),
  );

const bootstrapFailure = (message: string, cause: unknown) =>
  new LandoRuntimeBootstrapError({
    message,
    stage: "plugins",
    cause,
    remediation:
      "Repair bundled or user plugin discovery (invalid manifests, missing modules) and re-run the command.",
  });

export const withPluginLayerOverrides = <A, E, R>(
  runtimeLayer: Layer.Layer<A | PluginContributionGraph, E, R>,
): Layer.Layer<A | PluginContributionGraph, E, R> => {
  const hostOverrides = Layer.effectContext(
    Effect.map(PluginContributionGraph, (graph) => graph.hostContext),
  ).pipe(Layer.provide(runtimeLayer));
  return Layer.merge(runtimeLayer, hostOverrides);
};
