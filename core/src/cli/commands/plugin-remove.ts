import { existsSync } from "node:fs";
import { lstat, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import {
  type InstalledPluginRegistryEntry,
  isInstalledPluginRegistryRejection,
  mutateInstalledPluginRegistry,
  readInstalledPluginRegistry,
} from "@lando/engine/plugins/installed-registry";
import { folderAppName } from "@lando/landofile/app-name";
import { findLandofilePath } from "@lando/landofile/discovery";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type CommandConfirmationError,
  CommandInputValidationError,
  type ConfigError,
  PluginManifestError,
  PluginOperationError,
  PluginPackageOperationError,
  causeMessage,
  isErrnoCode,
} from "@lando/sdk/errors";
import { PluginTrustStore } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { parseNpmPackageSpec } from "@lando/source-acquisition/npm";
import { Effect, Option, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { forgetPluginCommandInputs } from "../plugin-command-inputs-store";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { bunSelfRun } from "./bun-self-runner";
import { redactPluginPackageError } from "./plugin-package-error";
import { updateManagedRootManifest } from "./plugin-remove-manifest";
import { resolvePluginToolingCacheRoot, resolvePluginsRoot } from "./plugin-roots";

const REGISTRY_NAME_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i;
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

/** An installed plugin about to be removed. */
export interface PluginRemoval {
  readonly name: string;
  /** Its install record, or undefined when only its files were found. */
  readonly entry: InstalledPluginRegistryEntry | undefined;
  readonly trustStatus: PluginRemoveResult["trustStatus"];
}

export interface PluginRemoveOptions {
  readonly name: string;
  /** Approves the removal before the registry is locked; not called when nothing is installed. */
  readonly confirm?: (removal: PluginRemoval) => Effect.Effect<void, CommandConfirmationError>;
  readonly revokeTrust?: boolean;
  readonly userDataRoot?: string;
  readonly cacheRoot?: string;
  readonly pluginsRoot?: string;
  readonly cwd?: string;
}

export const PluginRemoveResultSchema = Schema.Struct({
  pluginName: Schema.String,
  removed: Schema.Boolean,
  trustStatus: Schema.Literals(["none", "retained", "revoked"]),
});
export type PluginRemoveResult = typeof PluginRemoveResultSchema.Type;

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

const removeIoError = (pluginName: string, action: string, cause: unknown): PluginOperationError =>
  new PluginOperationError({
    message: `Could not ${action} for plugin ${pluginName}: ${causeMessage(cause)}`,
    commandId: PLUGIN_REMOVE_COMMAND_ID,
    pluginName,
    reason: "io",
    remediation: "Check permissions and directory state under the plugins root, then retry.",
  });

const activeLandofileRefusal = Effect.fnUntraced(function* (name: string, cwd: string) {
  const landofilePath = yield* findLandofilePath(cwd);
  if (landofilePath === undefined) return undefined;
  const content = yield* Effect.tryPromise({
    try: () => readFile(landofilePath, "utf8"),
    catch: (cause) => removeIoError(name, `read active Landofile ${landofilePath}`, cause),
  });
  if (!landofileReferencesPlugin(content, name)) return undefined;
  const appName =
    content.match(/^name:\s*['"]?([^'"#\n]+)['"]?/mu)?.[1]?.trim() ??
    (yield* folderAppName(dirname(landofilePath)));
  return new PluginOperationError({
    message: `Plugin ${name} is referenced by active Landofile ${landofilePath}.`,
    commandId: PLUGIN_REMOVE_COMMAND_ID,
    pluginName: name,
    reason: "referenced-by-app",
    remediation: `Remove ${name} from the plugins: block in app ${appName} (${landofilePath}), then retry \`lando plugin:remove ${name}\`.`,
  });
});

/**
 * Walk every path component under `pluginsRoot` with `lstat` before deleting.
 * Rejects any intermediate symlink so recursive removal can never escape `pluginsRoot`,
 * and optionally allows a leaf symlink (for cleaning up linked/dangling plugin entries).
 */
const inspectRemovablePath = async (
  pluginsRoot: string,
  targetPath: string,
  pluginName: string,
  options: { readonly allowLeafSymlink: boolean },
): Promise<"absent" | "present"> => {
  const root = resolve(pluginsRoot);
  const target = resolve(targetPath);
  const rel = relative(root, target);
  if (!isPathWithin(root, target) || rel === "" || isAbsolute(rel)) {
    throw new PluginOperationError({
      message: `Refusing to remove unsafe plugin path ${target}: escapes ${root}.`,
      commandId: PLUGIN_REMOVE_COMMAND_ID,
      pluginName,
      reason: "unsafe-destination",
      remediation: "Inspect the plugin registry entry and plugins root before retrying.",
    });
  }
  const parts = rel.split(sep);
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index] as string);
    const stats = await lstat(current).catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return undefined;
      throw cause;
    });
    if (stats === undefined) return "absent";
    const isLeaf = index === parts.length - 1;
    if (!isLeaf) {
      if (!stats.isDirectory()) {
        throw new PluginOperationError({
          message: `Refusing to remove ${target}: intermediate path ${current} is not a real directory.`,
          commandId: PLUGIN_REMOVE_COMMAND_ID,
          pluginName,
          reason: "unsafe-destination",
          remediation: "Remove any symlink inside the plugins root manually, then retry.",
        });
      }
      continue;
    }
    if (!options.allowLeafSymlink && stats.isSymbolicLink()) {
      throw new PluginOperationError({
        message: `Refusing to remove ${target}: unexpected symbolic link inside ${root}.`,
        commandId: PLUGIN_REMOVE_COMMAND_ID,
        pluginName,
        reason: "unsafe-destination",
        remediation: "Remove the symbolic link manually or use `lando meta:plugin:unlink`, then retry.",
      });
    }
  }
  return "present";
};

const pruneEmptyParentsUpTo = async (path: string, stopAt: string): Promise<void> => {
  const root = resolve(stopAt);
  let current = dirname(resolve(path));
  while (current !== root && isPathWithin(root, current)) {
    const removed = await rmdir(current).then(
      () => true,
      () => false,
    );
    if (!removed) break;
    current = dirname(current);
  }
};

const trustStatusOnRemove = Effect.fnUntraced(function* (
  name: string,
  revokeTrust: boolean,
): Effect.fn.Return<PluginRemoveResult["trustStatus"], ConfigError> {
  const trustStore = yield* Effect.serviceOption(PluginTrustStore);
  if (Option.isNone(trustStore) || !(yield* trustStore.value.isPluginTrusted(name))) return "none";
  return revokeTrust ? "revoked" : "retained";
});

const settleTrustOnRemove = Effect.fnUntraced(function* (
  name: string,
  revokeTrust: boolean,
): Effect.fn.Return<PluginRemoveResult["trustStatus"], ConfigError> {
  const status = yield* trustStatusOnRemove(name, revokeTrust);
  const trustStore = yield* Effect.serviceOption(PluginTrustStore);
  if (status === "revoked" && Option.isSome(trustStore)) yield* trustStore.value.untrustPlugin(name);
  return status;
});

interface InstallLocation {
  readonly pluginsRoot: string;
  readonly name: string;
  readonly moduleDir: string;
  readonly versionedDir: string;
}

/** Read what is installed under this name, refusing any path that removal could follow out of the root. */
const inspectInstall = Effect.fnUntraced(function* (location: InstallLocation) {
  const { pluginsRoot, name, moduleDir, versionedDir } = location;
  const resolvedRoot = resolve(pluginsRoot);
  const registry = yield* Effect.tryPromise({
    try: () => readInstalledPluginRegistry(pluginsRoot),
    catch: (cause) => removeIoError(name, "read installed plugin registry", cause),
  });
  const previous = registry[name];
  const recordedPath =
    previous !== undefined && previous.source !== "linked" ? resolve(previous.path) : undefined;
  const candidateRecordedPath = (() => {
    if (
      recordedPath === undefined ||
      recordedPath === resolvedRoot ||
      recordedPath === versionedDir ||
      isPathWithin(versionedDir, recordedPath) ||
      !isPathWithin(resolvedRoot, recordedPath)
    ) {
      return undefined;
    }
    const [firstSegment] = relative(resolvedRoot, recordedPath).split(sep);
    if (firstSegment === undefined || RESERVED_PLUGIN_ROOT_NAMES.has(firstSegment)) return undefined;
    for (const [otherName, otherEntry] of Object.entries(registry)) {
      if (otherName === name) continue;
      const otherPath = resolve(otherEntry.path);
      if (
        otherPath === recordedPath ||
        isPathWithin(recordedPath, otherPath) ||
        isPathWithin(otherPath, recordedPath)
      ) {
        return undefined;
      }
    }
    return recordedPath;
  })();

  const checkPath = (targetPath: string, allowLeafSymlink: boolean) =>
    Effect.tryPromise({
      try: () => inspectRemovablePath(resolvedRoot, targetPath, name, { allowLeafSymlink }),
      catch: (cause) =>
        cause instanceof PluginOperationError ? cause : removeIoError(name, `inspect ${targetPath}`, cause),
    });
  const hasModuleDir = (yield* checkPath(moduleDir, false)) === "present";
  const hasVersionedDir = (yield* checkPath(versionedDir, true)) === "present";
  const safeRecordedPath =
    candidateRecordedPath !== undefined && (yield* checkPath(candidateRecordedPath, false)) === "present"
      ? candidateRecordedPath
      : undefined;
  return {
    installed: hasModuleDir || hasVersionedDir || safeRecordedPath !== undefined,
    entry: previous,
    hasModuleDir,
    hasVersionedDir,
    safeRecordedPath,
  };
});

export const pluginRemove = Effect.fn("PluginRemove.remove")(function* (options: PluginRemoveOptions) {
  if (options.name === "") {
    return yield* Effect.fail(
      new CommandInputValidationError({
        target: PLUGIN_REMOVE_COMMAND_ID,
        field: "name",
        kind: "arg",
        reason: "required",
        message: "Plugin name is required.",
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

  const pluginsRoot = yield* resolvePluginsRoot(options);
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

  const revokeTrust = options.revokeTrust === true;
  const cacheRoot = yield* resolvePluginToolingCacheRoot(options.cacheRoot);
  if (!existsSync(pluginsRoot)) {
    const trustStatus = yield* settleTrustOnRemove(options.name, revokeTrust);
    if (trustStatus === "revoked") yield* invalidateAppToolingCaches({ cacheRoot });
    return { pluginName: options.name, removed: false, trustStatus };
  }

  const location = { pluginsRoot, name: options.name, moduleDir, versionedDir };
  const previewed = options.confirm === undefined ? undefined : yield* inspectInstall(location);
  if (options.confirm !== undefined && previewed?.installed === true)
    yield* options.confirm({
      name: options.name,
      entry: previewed.entry,
      trustStatus: yield* trustStatusOnRemove(options.name, revokeTrust),
    });

  // Followed before deletion: afterwards a symlinked root no longer resolves.
  let removedRoots: ReadonlySet<string> = new Set();
  return yield* mutateInstalledPluginRegistry(
    { pluginsRoot, mutation: { operation: "remove", name: options.name } },
    (commit) =>
      Effect.gen(function* () {
        const current = yield* inspectInstall(location);
        if (previewed !== undefined && current.installed && !Bun.deepEquals(previewed, current))
          return yield* new PluginOperationError({
            message: `Plugin ${options.name} changed before Lando could remove it, so it was left in place.`,
            commandId: PLUGIN_REMOVE_COMMAND_ID,
            pluginName: options.name,
            reason: "manifest-changed",
            remediation: `Run \`lando plugin:remove ${options.name}\` again to review what is installed now.`,
          });
        const { installed, hasModuleDir, hasVersionedDir, safeRecordedPath } = current;
        const roots = [moduleDir, versionedDir, ...(current.entry === undefined ? [] : [current.entry.path])];
        removedRoots = new Set(
          yield* Effect.promise(() =>
            Promise.all(roots.map((root) => realpath(root).catch(() => resolve(root)))),
          ),
        );
        if (!installed) {
          yield* Effect.tryPromise({
            try: commit,
            catch: (cause) => removeIoError(options.name, "update plugin registry", cause),
          });
          const trustStatus = yield* settleTrustOnRemove(options.name, revokeTrust);
          yield* invalidateAppToolingCaches({ cacheRoot });
          return { pluginName: options.name, removed: false, trustStatus };
        }

        if (hasModuleDir) {
          yield* uninstallViaBunSelf(options.name, pluginsRoot);
          yield* Effect.tryPromise({
            try: () => updateManagedRootManifest(pluginsRoot, options.name),
            catch: (cause) =>
              cause instanceof PluginManifestError
                ? cause
                : new PluginOperationError({
                    message: `Failed to update managed plugin root package.json: ${String(cause)}`,
                    commandId: PLUGIN_REMOVE_COMMAND_ID,
                    pluginName: options.name,
                    reason: "io",
                    remediation: "Repair the managed plugin root package.json, then retry plugin removal.",
                  }),
          });
          yield* Effect.tryPromise({
            try: () => rm(moduleDir, { recursive: true, force: true }),
            catch: (cause) => removeIoError(options.name, `remove ${moduleDir}`, cause),
          });
        }
        if (hasVersionedDir) {
          yield* Effect.tryPromise({
            try: async () => {
              await rm(versionedDir, { recursive: true, force: true });
              await pruneEmptyParentsUpTo(versionedDir, pluginsRoot);
            },
            catch: (cause) => removeIoError(options.name, `remove ${versionedDir}`, cause),
          });
        }
        if (safeRecordedPath !== undefined) {
          yield* Effect.tryPromise({
            try: async () => {
              await rm(safeRecordedPath, { recursive: true, force: true });
              await pruneEmptyParentsUpTo(safeRecordedPath, pluginsRoot);
            },
            catch: (cause) => removeIoError(options.name, `remove ${safeRecordedPath}`, cause),
          });
        }

        yield* Effect.tryPromise({
          try: commit,
          catch: (cause) => removeIoError(options.name, "update plugin registry", cause),
        });
        yield* invalidateAppToolingCaches({ cacheRoot });
        const trustStatus = yield* settleTrustOnRemove(options.name, revokeTrust);
        return { pluginName: options.name, removed: true, trustStatus };
      }),
  ).pipe(
    mapFailures((cause) =>
      isInstalledPluginRegistryRejection(cause)
        ? new PluginOperationError({
            message: cause.message,
            commandId: PLUGIN_REMOVE_COMMAND_ID,
            pluginName: options.name,
            reason: "io",
            remediation: "Inspect the plugin registry entry, then retry plugin removal.",
          })
        : cause,
    ),
    Effect.tap(() => Effect.forEach(removedRoots, (root) => forgetPluginCommandInputs(cacheRoot, root))),
  );
}, Effect.scoped);

const removalFacts = (entry: PluginRemoval["entry"]) => {
  if (entry === undefined)
    return {
      subject: "",
      effect:
        "Its files are deleted. It has no install record, so Lando cannot tell its version or where it came from.",
    };
  if (entry.source === "linked") {
    const checkout = entry.linkedPath ?? entry.path;
    return {
      subject: ` ${entry.version}, linked from ${checkout}`,
      effect: `Your files there are kept. Apps lose what it adds until you run \`lando meta:plugin:link ${checkout}\`.`,
    };
  }
  const spec = entry.git?.spec ?? `${entry.name}@${entry.version}`;
  return {
    subject: ` ${entry.version}, installed from ${entry.git === undefined ? "npm" : `${spec} at ${entry.git.commit.slice(0, 7)}`}`,
    effect: `Its files are deleted. Apps lose what it adds until you run \`lando plugin:add ${spec}\`.`,
  };
};

/** What plugin:remove asks before it removes an installed plugin. */
export const pluginRemovalQuestion = ({ name, entry, trustStatus }: PluginRemoval) => {
  const { subject, effect } = removalFacts(entry);
  const trust = {
    none: "",
    retained: " Its saved trust grant is kept.",
    revoked: " Its saved trust grant is revoked too.",
  }[trustStatus];
  return {
    message: `Remove plugin ${name}${subject}? ${effect}${trust}`,
    steps: [
      `Remove plugin ${name}${subject}.`,
      ...(trustStatus === "revoked" ? [`Revoke the saved trust grant for ${name}.`] : []),
    ],
  };
};

const trustSubtitle = (result: PluginRemoveResult): string | undefined => {
  if (result.trustStatus === "revoked") return "Trust grant revoked.";
  if (result.trustStatus === "retained")
    return `Trust grant retained; run \`lando plugin:trust revoke ${result.pluginName}\` to revoke it.`;
  return undefined;
};

export const renderPluginRemoveResult = (result: PluginRemoveResult, ctx?: RenderContext): string => {
  const note = trustSubtitle(result);
  return renderUiResult(
    uiVerdict({
      title: result.removed ? `Removed ${result.pluginName}` : `Not installed · ${result.pluginName}`,
      tone: result.removed ? "ok" : "info",
      variant: "compact",
      ...(note === undefined ? {} : { subtitle: note }),
    }),
    ctx,
    () => {
      const headline = result.removed
        ? `removed: ${result.pluginName}`
        : `not-installed: ${result.pluginName} (no-op)`;
      return note === undefined ? headline : `${headline}\ntrust: ${result.trustStatus} (${note})`;
    },
  );
};
