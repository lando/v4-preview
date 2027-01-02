import { withConfigRootResolution } from "@lando/engine/config/roots";
import {
  PluginContributionGraph,
  type PluginContributionGraphShape,
} from "@lando/engine/plugins/contribution-graph";
import {
  PluginManifestResolution,
  type ResolvedPluginManifests,
  resolvePluginManifests,
} from "@lando/engine/plugins/manifest-resolution";
import { cliRuntimeOptions, disablePluginsFromSources } from "@lando/engine/runtime/cli-options";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { type ConfigError, PluginDescriptorMismatchError } from "@lando/sdk/errors";
import { PluginManifest } from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";
import { BUNDLED_PLUGIN_MANIFESTS } from "./generated/bundled-command-descriptors";
import { projectPluginServices } from "./project-plugin-services";
import { resolvableLandoPaths } from "./resolvable-lando-paths";

const acquirePluginCommandGraph = Effect.fnUntraced(function* (resolution: ResolvedPluginManifests) {
  const invocation = yield* CliInvocation;
  yield* Effect.promise(() => import("../runtime/bundled-plugins"));
  const cwd = yield* discoveryCwd();
  return yield* Effect.scoped(
    PluginContributionGraph.pipe(
      Effect.provide(
        makeLandoRuntime(
          cliRuntimeOptions(
            {
              bootstrap: "plugins",
              cwd,
              plugins: { policy: "discovery", layers: [Layer.succeed(PluginManifestResolution, resolution)] },
            },
            invocation.env,
            invocation.coldConfig,
          ),
        ),
      ),
    ),
  );
});

export const acquirePluginCommandMetadata = Effect.fnUntraced(function* (): Effect.fn.Return<
  PluginContributionGraphShape,
  ConfigError
> {
  const invocation = yield* CliInvocation;
  const paths = yield* withConfigRootResolution(() =>
    makeLandoPaths(invocation, ["userConfRoot", "userDataRoot", "systemPluginRoot"]),
  );
  const cwd = yield* discoveryCwd();
  const allPaths = resolvableLandoPaths(invocation, ["userConfRoot", "userCacheRoot", "userDataRoot"]);
  const services = allPaths === undefined ? Layer.empty : projectPluginServices(allPaths, invocation);
  const selected = yield* resolvePluginManifests({
    bundled: BUNDLED_PLUGIN_MANIFESTS.map((manifest) => ({
      manifest: Schema.decodeUnknownSync(PluginManifest)(manifest),
      source: "bundled" as const,
    })),
    directories: [
      { source: "system", path: paths.systemPluginsDir },
      { source: "user", path: paths.pluginsDir },
    ],
    cwd,
    disable: disablePluginsFromSources({ env: invocation.env, coldConfig: invocation.coldConfig }),
  }).pipe(Effect.provide(services));
  let graph: Promise<PluginContributionGraphShape> | undefined;
  const loadedCandidate = async (command: (typeof selected.commands)[number]) =>
    (await graph)?.commands.find(
      (entry) =>
        entry.id === command.id && entry.pluginName === command.pluginName && entry.source === command.source,
    );
  return {
    plugins: selected.plugins,
    globalPlugins: selected.globalPlugins,
    certificateAuthorities: [],
    hostContext: yield* Effect.context<never>(),
    diagnostics: selected.diagnostics,
    commands: selected.commands.map((command) => ({
      ...command,
      load: async () => {
        graph ??= Effect.runPromise(
          acquirePluginCommandGraph(selected).pipe(
            // A listing or a command's own flags ask nothing. The command asks when it runs.
            Effect.provideService(CliInvocation, { ...invocation, projectPlugins: "skip" }),
          ),
        );
        const candidate = await loadedCandidate(command);
        if (candidate === undefined)
          throw new PluginDescriptorMismatchError({
            pluginName: command.pluginName,
            kind: "commands",
            declared: [command.id],
            provided: [],
            message: `Plugin ${command.pluginName} has no loader for ${command.id}.`,
            remediation: "Provide a loader for the selected manifest command.",
          });
        return candidate.load();
      },
      loadedImplementation: async () => (await loadedCandidate(command))?.loadedImplementation?.(),
    })),
  };
});
