import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import { isPluginUnlinkNotLinkedCause, revertPluginLink } from "@lando/engine/operations/plugin-link";
import { type LandoCommandError, NotImplementedError, PluginManifestError } from "@lando/sdk/errors";
import type { ConfigService } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";

export class PluginUnlinkNotLinkedError extends Schema.TaggedError<PluginUnlinkNotLinkedError>()(
  "PluginUnlinkNotLinkedError",
  {
    message: Schema.String,
    commandId: Schema.Literal("meta:plugin:unlink"),
    pluginName: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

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
  LandoCommandError | NotImplementedError | PluginManifestError | PluginUnlinkNotLinkedError,
  ConfigService
> {
  const pluginsRoot = yield* resolvePluginsRoot(options, "meta:plugin:unlink");
  const pluginName = options.name;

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
      if (cause instanceof PluginUnlinkNotLinkedError || cause instanceof PluginManifestError) return cause;
      if (isPluginUnlinkNotLinkedCause(cause)) {
        return new PluginUnlinkNotLinkedError({
          message: cause.message,
          commandId: "meta:plugin:unlink",
          pluginName: cause.pluginName,
          remediation: notLinkedRemediation,
        });
      }
      return new NotImplementedError({
        message: `Plugin unlink failed for ${pluginName}: ${String(cause)}`,
        commandId: "meta:plugin:unlink",
        remediation: "Check the linked plugin state under <userDataRoot>/plugins and retry.",
      });
    },
  });
  yield* invalidateAppToolingCaches({ cacheRoot: yield* resolvePluginToolingCacheRoot(options.cacheRoot) });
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
