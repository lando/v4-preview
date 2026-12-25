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
  });
  let graph: Promise<PluginContributionGraphShape> | undefined;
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
          acquirePluginCommandGraph(selected).pipe(Effect.provideService(CliInvocation, invocation)),
        );
        const candidate = (await graph).commands.find(
          (entry) =>
            entry.id === command.id &&
            entry.pluginName === command.pluginName &&
            entry.source === command.source,
        );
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
      loadedImplementation: async () => {
        const owner = (await graph)?.plugins.find(
          (plugin) => plugin.manifest.name === command.pluginName && plugin.source === command.source,
        );
        return owner?.implementationStable === true ? owner.implementation : undefined;
      },
    })),
  };
});
