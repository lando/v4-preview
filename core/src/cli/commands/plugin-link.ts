import { resolve } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import { validatePluginManifest } from "@lando/engine/operations/plugin-install";
import {
  applyPluginLink,
  assertInsidePluginsRoot,
  isPluginLinkConflictCause,
} from "@lando/engine/operations/plugin-link";
import {
  type ConfigError,
  type LandoCommandError,
  PluginLinkConflictError,
  PluginManifestError,
  PluginOperationError,
} from "@lando/sdk/errors";
import type { ConfigService, ProcessRunner } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { refreshPluginCommandInputs } from "../plugin-command-inputs-refresh";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";

export interface PluginLinkOptions {
  readonly path?: string;
  readonly cwd?: string;
  readonly userDataRoot?: string;
  readonly pluginsRoot?: string;
  readonly cacheRoot?: string;
}

export interface PluginLinkResult {
  readonly pluginName: string;
  readonly linkedPath: string;
  readonly registryEntry: string;
}

export const PluginLinkResultSchema = Schema.Struct({
  pluginName: Schema.String,
  linkedPath: Schema.String,
  registryEntry: Schema.String,
});

const conflictRemediation =
  "Remove the installed plugin entry before linking this local authoring checkout. Lando does not replace an installed entry automatically.";

export const pluginLink = Effect.fn("PluginLink.link")(function* (
  options: PluginLinkOptions = {},
): Effect.fn.Return<
  PluginLinkResult,
  ConfigError | LandoCommandError | PluginManifestError | PluginLinkConflictError | PluginOperationError,
  ConfigService | ProcessRunner
> {
  const pluginsRoot = yield* resolvePluginsRoot(options);
  const cwd = options.cwd ?? (yield* CliInvocation).cwd;
  const linkedPath = resolve(cwd, options.path ?? ".");
  const { manifest } = yield* Effect.tryPromise({
    try: () => validatePluginManifest(linkedPath),
    catch: (cause) =>
      cause instanceof PluginManifestError
        ? cause
        : new PluginManifestError({
            message: `Plugin manifest validation failed in ${linkedPath}.`,
            issues: [{ path: [], message: String(cause) }],
            remediation: `Check package.json in ${linkedPath} and correct the reported manifest issues.`,
          }),
  });
  const registryEntry = resolve(pluginsRoot, manifest.name);
  // Refuse before any filesystem mutation if the manifest name resolves
  // outside the plugins root (PluginName is an unvalidated branded string,
  // so a hostile package.json could otherwise cause `mkdir` to create
  // parent directories outside <userDataRoot>/plugins/ before the
  // collision/containment check inside `prepareRegistryEntry` fires).
  yield* Effect.try({
    try: () => assertInsidePluginsRoot(pluginsRoot, registryEntry, manifest.name),
    catch: (cause) =>
      cause instanceof PluginManifestError
        ? cause
        : new PluginManifestError({
            message: `Plugin ${manifest.name} link target resolves outside ${pluginsRoot}.`,
            pluginName: manifest.name,
            issues: [{ path: [], message: String(cause) }],
            remediation: "Use an npm package name that stays inside the plugins directory.",
          }),
  });

  yield* Effect.tryPromise({
    try: () =>
      applyPluginLink({
        pluginsRoot,
        linkedPath,
        pluginName: manifest.name,
        version: manifest.version,
      }),
    catch: (cause) => {
      if (
        cause instanceof PluginOperationError ||
        cause instanceof PluginLinkConflictError ||
        cause instanceof PluginManifestError
      ) {
        return cause;
      }
      if (isPluginLinkConflictCause(cause)) {
        return new PluginLinkConflictError({
          message: cause.message,
          commandId: "meta:plugin:link",
          pluginName: cause.pluginName,
          existingPath: cause.existingPath,
          remediation: conflictRemediation,
        });
      }
      return new PluginOperationError({
        message: `Plugin link failed for ${manifest.name}: ${String(cause)}`,
        commandId: "meta:plugin:link",
        pluginName: manifest.name,
        reason: "io",
        remediation: "Check the plugin authoring path and retry.",
      });
    },
  });
  const cacheRoot = yield* resolvePluginToolingCacheRoot(options.cacheRoot);
  yield* invalidateAppToolingCaches({ cacheRoot });
  yield* refreshPluginCommandInputs({ manifest, packageRoot: linkedPath, cacheRoot });
  return { pluginName: manifest.name, linkedPath, registryEntry };
});

export const renderPluginLinkResult = (result: PluginLinkResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: `Linked ${result.pluginName}`,
      tone: "ok",
      kv: [
        { label: "Linked path", value: result.linkedPath },
        { label: "Registry entry", value: result.registryEntry },
      ],
    }),
    ctx,
    () =>
      [
        `plugin-link: ${result.pluginName}`,
        `linked-path: ${result.linkedPath}`,
        `registry-entry: ${result.registryEntry}`,
        "result: linked",
      ].join("\n"),
  );
