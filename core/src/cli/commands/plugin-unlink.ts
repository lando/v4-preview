import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import { isPluginUnlinkNotLinkedCause, revertPluginLink } from "@lando/engine/operations/plugin-link";
import {
  type ConfigError,
  type LandoCommandError,
  PluginManifestError,
  PluginOperationError,
  PluginUnlinkNotLinkedError,
} from "@lando/sdk/errors";
import type { ConfigService } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { forgetPluginCommandInputs } from "../plugin-command-inputs-store";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";

export interface PluginUnlinkOptions {
  readonly name: string;
  readonly userDataRoot?: string;
  readonly pluginsRoot?: string;
  readonly cacheRoot?: string;
}

export interface PluginUnlinkResult {
  readonly pluginName: string;
  readonly registryEntry: string;
  readonly action: "removed";
}

export const PluginUnlinkResultSchema = Schema.Struct({
  pluginName: Schema.String,
  registryEntry: Schema.String,
  action: Schema.Literal("removed"),
});

const notLinkedRemediation =
  "Only locally linked plugins can be unlinked. Use `lando plugin:remove <name>` to remove an installed plugin.";

export const pluginUnlink = Effect.fn("PluginUnlink.unlink")(function* (
  options: PluginUnlinkOptions,
): Effect.fn.Return<
  PluginUnlinkResult,
  ConfigError | LandoCommandError | PluginManifestError | PluginUnlinkNotLinkedError | PluginOperationError,
  ConfigService
> {
  const pluginsRoot = yield* resolvePluginsRoot(options);
  const pluginName = options.name;
  // Unlinking deletes the symlink that names the checkout, so follow it first.
  const linkedRoot = yield* Effect.promise(() =>
    realpath(resolve(pluginsRoot, pluginName)).catch(() => undefined),
  );

  const revertedResult = yield* Effect.tryPromise({
    try: async (): Promise<PluginUnlinkResult> => {
      const reverted = await revertPluginLink({ pluginsRoot, name: pluginName });
      return {
        pluginName,
        registryEntry: reverted.registryEntry,
        action: reverted.action,
      };
    },
    catch: (cause) => {
      if (
        cause instanceof PluginOperationError ||
        cause instanceof PluginUnlinkNotLinkedError ||
        cause instanceof PluginManifestError
      ) {
        return cause;
      }
      if (isPluginUnlinkNotLinkedCause(cause)) {
        return new PluginUnlinkNotLinkedError({
          message: cause.message,
          commandId: "meta:plugin:unlink",
          pluginName: cause.pluginName,
          remediation: notLinkedRemediation,
        });
      }
      return new PluginOperationError({
        message: `Plugin unlink failed for ${pluginName}: ${String(cause)}`,
        commandId: "meta:plugin:unlink",
        pluginName,
        reason: "io",
        remediation: "Check the linked plugin state under <userDataRoot>/plugins and retry.",
      });
    },
  });
  const cacheRoot = yield* resolvePluginToolingCacheRoot(options.cacheRoot);
  yield* invalidateAppToolingCaches({ cacheRoot });
  if (linkedRoot !== undefined) yield* forgetPluginCommandInputs(cacheRoot, linkedRoot);
  return revertedResult;
});

export const renderPluginUnlinkResult = (result: PluginUnlinkResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: `Unlinked ${result.pluginName}`,
      tone: "ok",
      variant: "compact",
      kv: [
        { label: "Registry entry", value: result.registryEntry },
        { label: "Action", value: result.action },
      ],
    }),
    ctx,
    () =>
      [
        `plugin-unlink: ${result.pluginName}`,
        `registry-entry: ${result.registryEntry}`,
        `result: ${result.action}`,
      ].join("\n"),
  );
