import { makeLandoPathsFromRoots, normalizeHostPlatform, resolveLandoRootsFromSources } from "@lando/paths";
import {
  type ConfigLayer,
  type ConfigSourceInputs,
  InvalidConfigFile,
  InvalidConfigRoot,
  RejectedEnvRoot,
  configRecord,
  mergeGlobalConfigSources,
} from "@lando/paths/config-sources";
import type { PluginManifest } from "@lando/sdk/schema";
import { Effect } from "effect";
import { commandAliasPolicyFromConfig } from "../commands/alias-policy.ts";
import type { BuiltInCommandFacts } from "../commands/ownership.ts";
import { resolvePluginManifests } from "../plugins/manifest-resolution.ts";

export interface ConfigDecoderInputs extends ConfigSourceInputs {
  readonly commandIds?: readonly string[];
  /** Built-in top-level aliases; authoring refuses a global `commandAliases` entry naming a fixed one. */
  readonly builtInAliases?: BuiltInCommandFacts["aliases"];
  readonly commandPlugins?: {
    readonly manifests: readonly PluginManifest[];
    readonly explicit?: readonly PluginManifest[];
    readonly system?: boolean;
    readonly user: boolean;
    readonly disable: readonly string[];
  };
}

/**
 * The command ids config values may name: `commandIds` for `notify.commands` (absent while the notify
 * plugin is disabled) and, when authoring (`excessKeys: "error"`), `aliasTargetIds` for global
 * `commandAliases.custom` targets and `builtInAliases` for the fixed aliases no entry may name, which
 * only authoring validates.
 */
export const configCommandIds = Effect.fnUntraced(function* (
  stack: readonly ConfigLayer[],
  inputs: ConfigDecoderInputs,
  excessKeys: "warn" | "error",
): Effect.fn.Return<{
  readonly commandIds?: ReadonlySet<string>;
  readonly aliasTargetIds?: ReadonlySet<string>;
  readonly builtInAliases?: BuiltInCommandFacts["aliases"];
}> {
  const fixed =
    excessKeys === "error" && inputs.builtInAliases !== undefined
      ? { builtInAliases: inputs.builtInAliases }
      : {};
  if (inputs.commandIds === undefined) return fixed;
  const ids = new Set(inputs.commandIds);
  const plugins = inputs.commandPlugins;
  const notifyValidated = plugins?.disable.includes("@lando/notify-lando") !== true;
  const directories: { source: "system" | "user"; path: string }[] = [];
  const { notify, commandAliases } = mergeGlobalConfigSources(stack).tree;
  // Installed plugins are scanned only when a configured id is not already known.
  const referenced = [
    ...(notifyValidated && configRecord(notify) && notify.enabled !== false && Array.isArray(notify.commands)
      ? notify.commands
      : []),
    ...(excessKeys === "error"
      ? Object.values(commandAliasPolicyFromConfig(commandAliases)?.custom ?? {})
      : []),
  ];
  if (
    (plugins?.user === true || plugins?.system === true) &&
    referenced.some((id) => typeof id === "string" && !ids.has(id))
  ) {
    let paths: ReturnType<typeof makeLandoPathsFromRoots>;
    try {
      paths = makeLandoPathsFromRoots(
        resolveLandoRootsFromSources(stack, [
          ...(plugins.system ? ["systemPluginRoot" as const] : []),
          ...(plugins.user ? ["userDataRoot" as const] : []),
        ]),
        normalizeHostPlatform({ env: inputs.env }),
      );
    } catch (error) {
      if (
        error instanceof RejectedEnvRoot ||
        error instanceof InvalidConfigFile ||
        error instanceof InvalidConfigRoot
      )
        return fixed; // Config decoding reports the source failure.
      throw error;
    }
    if (plugins.system) directories.push({ source: "system", path: paths.systemPluginsDir });
    if (plugins.user) directories.push({ source: "user", path: paths.pluginsDir });
  }
  const selected = yield* resolvePluginManifests({
    bundled: (plugins?.manifests ?? []).map((manifest) => ({ manifest, source: "bundled" as const })),
    explicit: (plugins?.explicit ?? []).map((manifest) => ({ manifest, source: "explicit" as const })),
    directories,
    disable: plugins?.disable ?? [],
  });
  for (const command of selected.commands) ids.add(command.id);
  return {
    ...fixed,
    ...(notifyValidated ? { commandIds: ids } : {}),
    ...(excessKeys === "error" ? { aliasTargetIds: ids } : {}),
  };
});
