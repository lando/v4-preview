import { mapFailures } from "@lando/sdk/command-result";
import {
  type HostApprovalRequiredError,
  LandoRuntimeBootstrapError,
  PluginDescriptorMismatchError,
  PluginLoadError,
} from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { PluginManifest, type ResolvedPluginInput } from "@lando/sdk/schema";
import { CertificateAuthority, PathsService } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, Result, Schema, Scope } from "effect";

import { AppPluginRoot, resolveAtPinnedApp } from "./app-plugin-root.ts";
import { resolveGraphCommands } from "./command-contributions.ts";
import type {
  GraphCertificateAuthorityCandidate,
  LoadedPluginContribution,
  PluginContributionGraph,
  PluginContributionGraphPolicy,
  PluginContributionGraphShape,
  pluginCertificateAuthorities,
} from "./contribution-observations.ts";
import { isPluginImplementationRace, loadInstalledPluginImplementation } from "./installed-plugin-loader.ts";
import {
  PluginManifestResolution,
  type ResolvedPluginManifests,
  resolvePluginManifests,
  samePluginSelection,
} from "./manifest-resolution.ts";
import { CatalogDiagnostics } from "./manifest-selection.ts";
import { type PluginCapabilityIndexError, makePluginCapabilityIndex } from "./module-set.ts";
import { systemPluginsFromModules } from "./plugin-discovery.ts";
import { admitProjectPlugins } from "./project-plugins.ts";
import { pluginSelectionDirectories } from "./selection.ts";

export const buildContributionLayer = <R>(
  graphService: typeof PluginContributionGraph,
  policy: PluginContributionGraphPolicy<R>,
  modules: ReadonlyArray<LandoPluginModule>,
  authorities: typeof pluginCertificateAuthorities,
) =>
  Layer.effect(
    graphService,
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
      const services = yield* Effect.context<never>();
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
          directories: pluginSelectionDirectories(policy, paths),
          ...(discoverAppPlugins ? { appRoot, ...(cwd === undefined ? {} : { cwd }) } : {}),
          disable: policy.discovery.disable,
        });
      const resolveAt = (cwd: string) => resolveSelection({ cwd });
      const pinnedSelection = Option.map(appScope, (scope) =>
        resolveAtPinnedApp(scope, (appRoot) => resolveSelection({ appRoot })),
      );
      const initial = Option.isSome(pinnedSelection)
        ? yield* pinnedSelection.value
        : Option.isSome(suppliedResolution)
          ? suppliedResolution.value
          : yield* resolveAt(policy.cwd);
      const refresh = Option.getOrElse(pinnedSelection, () => initial.refresh());
      const mode = policy.projectPlugins ?? "check";
      const admit = Effect.fnUntraced(function* (
        selection: ResolvedPluginManifests,
      ): Effect.fn.Return<ResolvedPluginManifests, HostApprovalRequiredError> {
        if (!(yield* admitProjectPlugins(selection.projectPlugins, mode))) return selection;
        const approved = { ...selection, ...(yield* refresh) };
        // What changed since the question is not what the user approved.
        yield* admitProjectPlugins(approved.projectPlugins, "check");
        return approved;
      });
      let selected = yield* admit(initial);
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
        const refreshed = yield* refresh;
        if (
          !samePluginSelection(selected.plugins, refreshed.plugins) ||
          !samePluginSelection(selected.globalPlugins, refreshed.globalPlugins) ||
          loadedPlugins.some(
            ({ loadFailure }) => loadFailure !== undefined && isPluginImplementationRace(loadFailure),
          )
        ) {
          selected = yield* admit({ ...selected, ...refreshed });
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
        certificateAuthorities: [...rawCandidates, ...authorities(merged)],
        commands: resolvedCommands.commands,
        matchedDisables: selected.matchedDisables,
        ...diagnostics,
        hostContext: rawContext,
        projectPluginCoordinates: selected.projectPlugins?.coordinates,
        ...(discoverAppPlugins
          ? {
              appPluginRefusal: (appRoot) =>
                resolveSelection({ appRoot }).pipe(
                  Effect.flatMap(({ projectPlugins }) => admitProjectPlugins(projectPlugins, "check")),
                  Effect.match({ onSuccess: () => undefined, onFailure: (refusal) => refusal }),
                  Effect.provide(services),
                ),
              matchesAppPluginSelection: (appRoot) =>
                resolveSelection({ appRoot }).pipe(
                  Effect.map(
                    (candidate) =>
                      (candidate.projectPlugins?.waiting.length ?? 0) === 0 &&
                      (candidate.projectPlugins?.refused.length ?? 0) === 0 &&
                      samePluginSelection(selected.plugins, candidate.plugins),
                  ),
                  Effect.provide(services),
                ),
            }
          : {}),
      };
      return graphService.of(graph);
    }),
  ).pipe(
    Layer.flatMap((context) =>
      Layer.succeedContext(Context.merge(Context.get(context, graphService).hostContext, context)),
    ),
  );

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

const bootstrapFailure = (message: string, cause: unknown) =>
  new LandoRuntimeBootstrapError({
    message,
    stage: "plugins",
    cause,
    remediation:
      "Repair bundled or user plugin discovery (invalid manifests, missing modules) and re-run the command.",
  });
