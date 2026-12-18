import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import {
  isInstalledPluginRegistryRejection,
  mutateInstalledPluginRegistry,
} from "@lando/engine/plugins/installed-registry";
import { findLandofilePath } from "@lando/landofile/discovery";
import { mapFailures } from "@lando/sdk/command-result";
import { NotImplementedError, PluginManifestError, PluginPackageOperationError } from "@lando/sdk/errors";
import { uiVerdict } from "@lando/sdk/ui";
import { parseNpmPackageSpec } from "@lando/source-acquisition/npm";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { bunSelfRun } from "./bun-self-runner";
import { redactPluginPackageError } from "./plugin-package-error";
import { updateManagedRootManifest } from "./plugin-remove-manifest";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";

const REGISTRY_NAME_RE = /^(@[^/]+\/)?[a-z0-9][a-z0-9._-]*$/i;
const RESERVED_PLUGIN_ROOT_NAMES = new Set([
  ".lando-plugin-mutation",
  ".lando-plugin-mutation.lck",
  ".lando-plugin-mutation.lock",
  "node_modules",
  "package.json",
  "package-lock.json",
  "bun.lockb",
  "registry.json",
]);

export interface PluginRemoveOptions {
  readonly name: string;
  readonly userDataRoot?: string;
  readonly cacheRoot?: string;
  readonly pluginsRoot?: string;
  readonly cwd?: string;
  readonly trustStore?: Set<string>;
}

export interface PluginRemoveResult {
  readonly pluginName: string;
  readonly removed: boolean;
}

export const PluginRemoveResultSchema = Schema.Struct({
  pluginName: Schema.String,
  removed: Schema.Boolean,
});

const PLUGIN_REMOVE_COMMAND_ID = "meta:plugin:remove" as const;

const uninstallViaBunSelf = Effect.fnUntraced(function* (name: string, cwd: string) {
  const result = yield* bunSelfRun({
    argv: ["remove", name],
    cwd,
    output: "quiet",
    verb: "remove",
    callerSubsystem: `plugin-remove:${PLUGIN_REMOVE_COMMAND_ID}:${name}`,
  });
  if (result.exitCode === 0) return;
  return yield* Effect.fail(
    yield* redactPluginPackageError(
      new PluginPackageOperationError({
        message: `Embedded Bun remove failed for ${name}.`,
        remediation: "Resolve the underlying bun remove error and retry `lando plugin:remove`.",
        commandId: PLUGIN_REMOVE_COMMAND_ID,
        operation: "remove",
        packageSpec: name,
        cwd,
        exitCode: result.exitCode,
      }),
      result.mode === "collected" ? result : undefined,
    ),
  );
});

const stripInlineComment = (line: string): string => line.replace(/\s+#.*$/u, "");

const pluginReferenceTokens = (value: string): ReadonlyArray<string> => {
  const tokens: string[] = [];
  let current = "";
  for (const char of value) {
    if (
      /\s/u.test(char) ||
      char === "," ||
      char === "[" ||
      char === "]" ||
      char === "{" ||
      char === "}" ||
      char === ":" ||
      char === "'" ||
      char === '"'
    ) {
      if (current !== "") tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current !== "") tokens.push(current);
  return tokens;
};

const pluginReferenceMatches = (token: string, name: string): boolean => {
  if (token === name) return true;
  try {
    return parseNpmPackageSpec(token).name === name;
  } catch {
    return false;
  }
};

const pluginReferenceListIncludes = (value: string, name: string): boolean =>
  pluginReferenceTokens(value).some((token) => pluginReferenceMatches(token, name));

const landofileReferencesPlugin = (content: string, name: string): boolean => {
  const lines = content.split(/\r?\n/u);
  let inPluginsBlock = false;
  let pluginsIndent = 0;
  for (const rawLine of lines) {
    const withoutComment = stripInlineComment(rawLine);
    if (withoutComment.trim() === "") continue;
    const indent = withoutComment.match(/^ */u)?.[0].length ?? 0;
    const text = withoutComment.trim();
    if (inPluginsBlock && indent <= pluginsIndent) inPluginsBlock = false;
    if (!inPluginsBlock && indent === 0 && text.startsWith("plugins:")) {
      const inlineValue = text.slice("plugins:".length).trim();
      if (inlineValue !== "" && pluginReferenceListIncludes(inlineValue, name)) return true;
      inPluginsBlock = true;
      pluginsIndent = indent;
      continue;
    }
    if (inPluginsBlock && pluginReferenceListIncludes(text, name)) return true;
  }
  return false;
};

const activeLandofileRefusal = Effect.fnUntraced(function* (name: string, cwd: string) {
  const landofilePath = yield* findLandofilePath(cwd);
  if (landofilePath === undefined) return undefined;
  const content = yield* Effect.promise(() => readFile(landofilePath, "utf8"));
  if (!landofileReferencesPlugin(content, name)) return undefined;
  const appName =
    content.match(/^name:\s*['"]?([^'"#\n]+)['"]?/mu)?.[1]?.trim() ?? basename(dirname(landofilePath));
  return new NotImplementedError({
    message: `Plugin ${name} is referenced by active Landofile ${landofilePath}.`,
    commandId: "meta:plugin:remove",
    remediation: `Remove ${name} from the plugins: block in app ${appName} (${landofilePath}), then retry \`lando plugin:remove ${name}\`.`,
  });
});

export const pluginRemove = Effect.fn("PluginRemove.remove")(function* (options: PluginRemoveOptions) {
  if (options.name === "") {
    return yield* Effect.fail(
      new NotImplementedError({
        message: "Plugin name is required.",
        commandId: "meta:plugin:remove",
        remediation: "Pass the plugin name, e.g. `lando plugin:remove @lando/plugin-php`.",
      }),
    );
  }
  if (!REGISTRY_NAME_RE.test(options.name)) {
    return yield* Effect.fail(
      new PluginManifestError({
        message: `Invalid plugin name: ${options.name}`,
        issues: [
          {
            path: [],
            message:
              "Plugin name must match the npm package-name grammar (`@scope/name` or `name`); path segments and version specifiers are rejected.",
          },
        ],
        remediation: "Pass an npm package name without a path or version specifier.",
      }),
    );
  }

  const pluginsRoot = yield* resolvePluginsRoot(options, "meta:plugin:remove");
  const modulesRoot = resolve(pluginsRoot, "node_modules");
  const moduleDir = resolve(modulesRoot, options.name);
  const moduleRel = relative(modulesRoot, moduleDir);
  if (moduleRel === "" || moduleRel.startsWith("..") || resolve(modulesRoot, moduleRel) !== moduleDir) {
    return yield* Effect.fail(
      new PluginManifestError({
        message: `Plugin name resolves outside ${modulesRoot}.`,
        pluginName: options.name,
        issues: [{ path: [], message: `refusing to recursively remove ${moduleDir}` }],
        remediation: "Pass the installed plugin's npm package name, not a filesystem path.",
      }),
    );
  }
  const versionedDir = resolve(pluginsRoot, options.name);
  const versionedRel = relative(pluginsRoot, versionedDir);
  if (
    versionedRel === "" ||
    versionedRel.startsWith("..") ||
    resolve(pluginsRoot, versionedRel) !== versionedDir
  ) {
    return yield* Effect.fail(
      new PluginManifestError({
        message: `Plugin name resolves outside ${pluginsRoot}.`,
        pluginName: options.name,
        issues: [{ path: [], message: `refusing to recursively remove ${versionedDir}` }],
        remediation: "Pass the installed plugin's npm package name, not a filesystem path.",
      }),
    );
  }
  if (RESERVED_PLUGIN_ROOT_NAMES.has(options.name)) {
    return yield* Effect.fail(
      new PluginManifestError({
        message: `Plugin name "${options.name}" is reserved; refusing to remove shared/managed plugins root entries.`,
        pluginName: options.name,
        issues: [
          { path: [], message: `refusing to recursively remove managed plugins root entry ${versionedDir}` },
        ],
        remediation: "Pass a plugin package name instead of a reserved plugins root entry.",
      }),
    );
  }

  const activeRefusal = yield* activeLandofileRefusal(
    options.name,
    options.cwd ?? (yield* CliInvocation).cwd,
  );
  if (activeRefusal !== undefined) return yield* Effect.fail(activeRefusal);

  if (!existsSync(pluginsRoot)) return { pluginName: options.name, removed: false };

  const cacheRoot = yield* resolvePluginToolingCacheRoot(options.cacheRoot);
  return yield* mutateInstalledPluginRegistry(
    { pluginsRoot, mutation: { operation: "remove", name: options.name } },
    (commit) =>
      Effect.gen(function* () {
        const hasModuleDir = existsSync(moduleDir);
        const hasVersionedDir = existsSync(versionedDir);
        if (!hasModuleDir && !hasVersionedDir) {
          yield* Effect.promise(commit);
          yield* invalidateAppToolingCaches({ cacheRoot });
          return { pluginName: options.name, removed: false };
        }

        if (hasModuleDir) {
          yield* uninstallViaBunSelf(options.name, pluginsRoot);
          yield* Effect.tryPromise({
            try: () => updateManagedRootManifest(pluginsRoot, options.name),
            catch: (cause) =>
              cause instanceof NotImplementedError
                ? cause
                : new NotImplementedError({
                    message: `Failed to update managed plugin root package.json: ${String(cause)}`,
                    commandId: PLUGIN_REMOVE_COMMAND_ID,
                    remediation: "Repair the managed plugin root package.json, then retry plugin removal.",
                  }),
          });
          yield* Effect.promise(() => rm(moduleDir, { recursive: true, force: true }));
        }
        if (hasVersionedDir) {
          yield* Effect.promise(() => rm(versionedDir, { recursive: true, force: true }));
        }

        yield* Effect.promise(commit);

        const trustStore = options.trustStore;
        if (trustStore !== undefined) trustStore.delete(options.name);
        yield* invalidateAppToolingCaches({ cacheRoot });
        return { pluginName: options.name, removed: true };
      }),
  ).pipe(
    mapFailures((cause) =>
      isInstalledPluginRegistryRejection(cause)
        ? new NotImplementedError({
            message: cause.message,
            commandId: PLUGIN_REMOVE_COMMAND_ID,
            remediation: "Inspect the plugin registry entry, then retry plugin removal.",
          })
        : cause,
    ),
  );
}, Effect.scoped);

export const renderPluginRemoveResult = (result: PluginRemoveResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: result.removed ? `Removed ${result.pluginName}` : `Not installed · ${result.pluginName}`,
      tone: result.removed ? "ok" : "info",
      variant: "compact",
      ...(result.removed ? {} : { subtitle: "no-op" }),
    }),
    ctx,
    () => (result.removed ? `removed: ${result.pluginName}` : `not-installed: ${result.pluginName} (no-op)`),
  );
