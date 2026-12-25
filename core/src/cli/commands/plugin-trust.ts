import { isAbsolute, resolve } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";

import { CommandInputValidationError, type ConfigError } from "@lando/sdk/errors";
import { PluginTrustStore } from "@lando/sdk/services";
import { uiDocument, uiList, uiSection, uiVerdict } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { countLabel } from "./panel-counts";
import { resolvePluginToolingCacheRoot } from "./plugin-roots";

const REGISTRY_NAME_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i;

export interface PluginTrustResult {
  readonly kind: "plugin";
  readonly pluginName: string;
}

export const PluginTrustResultSchema = Schema.Struct({
  kind: Schema.Literal("plugin"),
  pluginName: Schema.String,
});

export interface PluginTrustAuthoringRootResult {
  readonly kind: "authoring-root";
  readonly path: string;
}

export const PluginTrustAuthoringRootResultSchema = Schema.Struct({
  kind: Schema.Literal("authoring-root"),
  path: Schema.String,
});

export interface PluginTrustListResult {
  readonly kind: "list";
  readonly trustedPlugins: ReadonlyArray<string>;
  readonly trustedAuthoringRoots: ReadonlyArray<string>;
}

export const PluginTrustListResultSchema = Schema.Struct({
  kind: Schema.Literal("list"),
  trustedPlugins: Schema.Array(Schema.String),
  trustedAuthoringRoots: Schema.Array(Schema.String),
});

export interface PluginTrustRevokeResult {
  readonly kind: "revoke";
  readonly pluginName: string;
}

export const PluginTrustRevokeResultSchema = Schema.Struct({
  kind: Schema.Literal("revoke"),
  pluginName: Schema.String,
});

export const PluginTrustCommandResultSchema = Schema.Union([
  PluginTrustResultSchema,
  PluginTrustListResultSchema,
  PluginTrustRevokeResultSchema,
]);

export const pluginTrust = Effect.fn("PluginTrust.trust")(function* (input: {
  readonly name: string;
  readonly cacheRoot?: string;
}): Effect.fn.Return<PluginTrustResult, ConfigError | CommandInputValidationError, PluginTrustStore> {
  const { name } = input;
  if (name.trim() === "" || !REGISTRY_NAME_RE.test(name)) {
    return yield* Effect.fail(
      new CommandInputValidationError({
        target: "meta:plugin:trust",
        field: "action",
        kind: "arg",
        reason: "invalid",
        message: `Invalid plugin name: ${name}`,
        remediation: "Pass an npm plugin package name, e.g. `lando plugin:trust @lando/plugin-php`.",
      }),
    );
  }
  const store = yield* PluginTrustStore;
  yield* store.trustPlugin(name);
  yield* invalidateAppToolingCaches({ cacheRoot: yield* resolvePluginToolingCacheRoot(input.cacheRoot) });
  return { kind: "plugin", pluginName: name };
});

export const pluginTrustAuthoringRoot = Effect.fn("PluginTrust.trustAuthoringRoot")(function* (input: {
  readonly path: string;
  readonly cacheRoot?: string;
}): Effect.fn.Return<
  PluginTrustAuthoringRootResult,
  ConfigError | CommandInputValidationError,
  PluginTrustStore
> {
  const { path } = input;
  if (!isAbsolute(path)) {
    return yield* Effect.fail(
      new CommandInputValidationError({
        target: "meta:plugin:trust-authoring-root",
        field: "path",
        kind: "arg",
        reason: "invalid",
        message: `Plugin authoring root must be an absolute path: ${path}`,
        remediation: "Pass an absolute path, e.g. `lando plugin:trust-authoring-root /home/me/plugin`.",
      }),
    );
  }
  const resolved = resolve(path);
  const store = yield* PluginTrustStore;
  yield* store.trustAuthoringRoot(resolved);
  yield* invalidateAppToolingCaches({ cacheRoot: yield* resolvePluginToolingCacheRoot(input.cacheRoot) });
  return { kind: "authoring-root", path: resolved };
});

export const pluginTrustList = Effect.fn("PluginTrust.list")(function* (): Effect.fn.Return<
  PluginTrustListResult,
  ConfigError,
  PluginTrustStore
> {
  const store = yield* PluginTrustStore;
  const state = yield* store.read;
  return {
    kind: "list",
    trustedPlugins: state.trustedPlugins,
    trustedAuthoringRoots: state.trustedAuthoringRoots,
  };
});

export const pluginTrustRevoke = Effect.fn("PluginTrust.revoke")(function* (input: {
  readonly name: string;
  readonly cacheRoot?: string;
}): Effect.fn.Return<PluginTrustRevokeResult, ConfigError | CommandInputValidationError, PluginTrustStore> {
  const { name } = input;
  if (name.trim() === "") {
    return yield* Effect.fail(
      new CommandInputValidationError({
        target: "meta:plugin:trust",
        field: "name",
        kind: "arg",
        reason: "required",
        message: "Plugin name is required to revoke trust.",
        remediation: "Pass an npm plugin package name, e.g. `lando plugin:trust revoke @lando/plugin-php`.",
      }),
    );
  }
  if (!REGISTRY_NAME_RE.test(name)) {
    return yield* Effect.fail(
      new CommandInputValidationError({
        target: "meta:plugin:trust",
        field: "name",
        kind: "arg",
        reason: "invalid",
        message: `Invalid plugin name: ${name}`,
        remediation: "Pass an npm plugin package name, e.g. `lando plugin:trust revoke @lando/plugin-php`.",
      }),
    );
  }
  const store = yield* PluginTrustStore;
  yield* store.untrustPlugin(name);
  yield* invalidateAppToolingCaches({ cacheRoot: yield* resolvePluginToolingCacheRoot(input.cacheRoot) });
  return { kind: "revoke", pluginName: name };
});

export const renderPluginTrustResult = (result: PluginTrustResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: "Plugin trusted",
      tone: "ok",
      variant: "compact",
      subtitle: result.pluginName,
    }),
    ctx,
    () => `trusted-plugin: ${result.pluginName}`,
  );

export const renderPluginTrustAuthoringRootResult = (
  result: PluginTrustAuthoringRootResult,
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiVerdict({
      title: "Authoring root trusted",
      tone: "ok",
      variant: "compact",
      subtitle: result.path,
    }),
    ctx,
    () => `trusted-authoring-root: ${result.path}`,
  );

const listSection = (heading: string, values: ReadonlyArray<string>): string =>
  values.length === 0
    ? `${heading}: []`
    : [`${heading}:`, ...values.map((value) => `  - ${value}`)].join("\n");

export const renderPluginTrustListResult = (result: PluginTrustListResult, ctx?: RenderContext): string => {
  const counts = [];
  if (result.trustedPlugins.length) counts.push(countLabel(result.trustedPlugins.length, "plugin"));
  if (result.trustedAuthoringRoots.length)
    counts.push(countLabel(result.trustedAuthoringRoots.length, "authoring root"));
  return renderUiResult(
    uiDocument({
      title: "Plugin trust",
      tone: "info",
      sections: [
        uiSection("Plugins", [uiList(result.trustedPlugins, { empty: "No trusted plugins." })]),
        uiSection("Authoring roots", [
          uiList(result.trustedAuthoringRoots, { empty: "No trusted authoring roots." }),
        ]),
      ],
      ...(counts.length === 0 ? {} : { footer: counts.join(" · ") }),
    }),
    ctx,
    () =>
      [
        listSection("trusted-plugins", result.trustedPlugins),
        listSection("trusted-authoring-roots", result.trustedAuthoringRoots),
      ].join("\n"),
  );
};

export const renderPluginTrustRevokeResult = (result: PluginTrustRevokeResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: "Plugin trust revoked",
      tone: "ok",
      variant: "compact",
      subtitle: result.pluginName,
    }),
    ctx,
    () => `revoked-plugin: ${result.pluginName}`,
  );
