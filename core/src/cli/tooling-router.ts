import { compileBunShellScriptCommand } from "@lando/engine/cache/command-compiler";
import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import { resolveBunShellScript } from "@lando/landofile/bun-sh-script";
import { findAppRoot } from "@lando/landofile/discovery";
import {
  type BunShellScriptEmptyError,
  type BunShellScriptFrontMatterError,
  type CacheError,
  type CommandAliasConflictError,
  type CommandAliasTargetError,
  type LandofileFormConflictError,
  type NotImplementedError,
  ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import {
  type BuiltInCommandEntry,
  builtInCommandEntries,
  resolveBuiltInCommand,
} from "./built-in-command-registry";
import { commandAliasRegistrationError } from "./command-alias-policy";
import { type CommandCatalog, type CommandView, buildCommandCatalog, commandView } from "./command-catalog";
import { escapeDiagnosticText } from "./diagnostic-text";
import { commandNames } from "./help-names";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { toolingCacheRecovery } from "./tooling-cache-status";
import { readCliAppCommandCache } from "./tooling-command-cache";
import { type ToolingRoute, bunScriptRoute, normalizedToolingRoute } from "./tooling-route";

export {
  type NormalizedToolingRoute,
  type ToolingRoute,
  toolingVersionRequested,
} from "./tooling-route";

const canonicalBuiltIn = (commandId: string): BuiltInCommandEntry | undefined =>
  builtInCommandEntries.find((entry) => entry.spec.id === commandId);

export interface ResolveToolingRouteOptions {
  readonly cwd?: string;
  readonly cacheRoot?: string;
  readonly rebuild?: boolean;
  /** Allow the slow-rebuild stderr notice; callers that resolve before output modes are set decide here. */
  readonly rebuildNotice?: boolean;
  /** The invocation's plugin catalog; routing never acquires a second one. */
  readonly catalog?: PluginCommandCatalog;
}

export const toolingName = (token: string): string | undefined => {
  if (token.startsWith("-")) return undefined;
  if (token.startsWith("app:")) return token.slice("app:".length) || undefined;
  return token.includes(":") ? undefined : token;
};

const listPluginRows = (options: ResolveToolingRouteOptions) =>
  Effect.promise(() => (options.catalog ?? createPluginCommandCatalog()).list()).pipe(
    Effect.map((listing) => listing.rows),
  );

/**
 * Route a token by who owns it under the view's effective alias policy, or undefined when no command
 * owns it. Plugins only take tokens the built-in and tooling claims leave, and only custom targets
 * need plugin ids for validation, so a built-in token routes without acquiring plugin metadata.
 */
const routeByOwnership = Effect.fnUntraced(function* (
  token: string,
  view: CommandView,
  options: ResolveToolingRouteOptions,
  routeTooling: (catalog: CommandCatalog, id: string) => ToolingRoute = () => ({ _tag: "not-tooling" }),
): Effect.fn.Return<ToolingRoute | undefined, CommandAliasConflictError | CommandAliasTargetError> {
  const local = buildCommandCatalog([], view);
  const localOwner = local.namespace.lookup(token);
  const pluginsMatter =
    Object.keys(view.policy?.custom ?? {}).length > 0 ||
    localOwner.kind !== "command" ||
    localOwner.owner.source !== "built-in";
  const plugins = pluginsMatter ? yield* listPluginRows(options) : [];
  const catalog = pluginsMatter ? buildCommandCatalog(plugins, view) : local;
  const policyError = commandAliasRegistrationError({
    app: view.app,
    global: view.global,
    entries: view.entries,
    pluginIds: plugins.map((entry) => entry.id),
    token,
  });
  if (policyError !== undefined) return yield* Effect.fail(policyError);

  const ownership = catalog.namespace.lookup(token);
  switch (ownership.kind) {
    case "command": {
      const owner = ownership.owner;
      switch (owner.source) {
        case "built-in": {
          const entry = canonicalBuiltIn(owner.id);
          if (entry === undefined) return { _tag: "not-tooling" } as const;
          return { _tag: "built-in", commandId: owner.id, entry } as const;
        }
        case "plugin":
          return { _tag: "plugin", commandId: owner.id, token } as const;
        case "tooling":
          return routeTooling(catalog, owner.id);
        default:
          return owner satisfies never;
      }
    }
    case "alias-disabled":
      return { _tag: "alias-disabled", token } as const;
    case "reserved":
      return { _tag: "not-tooling" } as const;
    case "unowned":
      return undefined;
    default:
      return ownership satisfies never;
  }
});

export const resolveToolingRoute = Effect.fnUntraced(function* (
  token: string | undefined,
  options: ResolveToolingRouteOptions = {},
): Effect.fn.Return<
  ToolingRoute,
  | CacheError
  | LandofileFormConflictError
  | CommandAliasConflictError
  | CommandAliasTargetError
  | BunShellScriptEmptyError
  | BunShellScriptFrontMatterError
  | NotImplementedError
> {
  if (token === undefined) return { _tag: "not-tooling" } as const;
  if (canonicalBuiltIn(token) !== undefined) return { _tag: "not-tooling" } as const;
  // Flags are never tooling tokens; bail before app-root/cache so enabled:false
  // and disabled lists cannot capture --help/-h/--version/-V/-v.
  if (token.startsWith("-")) return { _tag: "not-tooling" } as const;
  const name = toolingName(token);

  const globalPolicy = options.catalog?.globalAliasPolicy;
  const appRoot = yield* findAppRoot(options.cwd);
  if (appRoot === undefined) {
    // Outside an app only the global alias policy can move a token off its built-in.
    if (globalPolicy === undefined) return { _tag: "not-tooling" } as const;
    const routed = yield* routeByOwnership(token, commandView(null, globalPolicy), options);
    return routed ?? ({ _tag: "not-tooling" } as const);
  }

  const receipt = yield* readCliAppCommandCache({
    cwd: appRoot,
    // A non-fresh index already yields to a built-in alias below; rebuilding first would only run
    // app compile side effects (include pinning) ahead of a command that owns its own policy.
    rebuild: options.rebuild !== false && resolveBuiltInCommand(token) === undefined,
    ...(options.rebuildNotice === undefined ? {} : { rebuildNotice: options.rebuildNotice }),
    ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
  }).pipe(
    // A built-in owns its Landofile policy (teardown tolerates the conflict, start reports it),
    // so only a tooling token fails here.
    Effect.catchTag("LandofileFormConflictError", (error) =>
      resolveBuiltInCommand(token) === undefined ? Effect.fail(error) : Effect.succeed(null),
    ),
  );
  if (receipt === null || receipt.status !== "fresh") {
    const registeredAlias = resolveBuiltInCommand(token);
    if (registeredAlias !== undefined) {
      return {
        _tag: "built-in",
        commandId: registeredAlias.spec.id,
        entry: registeredAlias,
      } as const;
    }
    if (name === undefined) return { _tag: "not-tooling" } as const;
    const commandId = `app:${name}`;
    if (receipt?.status === "rebuild-failed") {
      const { sourcePath, error } = receipt;
      return { _tag: "cache-miss", reason: "rebuild-failed", commandId, name, sourcePath, error } as const;
    }
    return {
      _tag: "cache-miss",
      commandId,
      name,
      ...toolingCacheRecovery(receipt ?? { status: "missing" }),
    } as const;
  }
  const cache = receipt.payload;
  const view = commandView(cache, globalPolicy);
  const routeFor = (catalog: CommandCatalog, entry: CommandIndexEntry) => {
    const names = commandNames(entry.id, catalog.namespace.command("tooling", entry.id)?.spellings ?? [], {
      taskName: true,
    });
    return entry.sourceKind === "bun-script"
      ? bunScriptRoute(entry, appRoot, cache, names)
      : normalizedToolingRoute(entry, names);
  };

  const canonicalEntry = cache.entries.find((candidate) => candidate.id === token);
  // The task's own name and colon names are the only spellings a plugin id can take from a task.
  if (canonicalEntry !== undefined)
    return routeFor(
      canonicalEntry.id.slice("app:".length).includes(":")
        ? buildCommandCatalog(yield* listPluginRows(options), view)
        : buildCommandCatalog([], view),
      canonicalEntry,
    );

  const routed = yield* routeByOwnership(token, view, options, (catalog, id) => {
    const entry = cache.entries.find((candidate) => candidate.id === id);
    return entry === undefined ? ({ _tag: "not-tooling" } as const) : routeFor(catalog, entry);
  });
  if (routed !== undefined) return routed;
  if (name === undefined) return { _tag: "not-tooling" } as const;
  const commandId = `app:${name}`;
  // An indexed task no spelling reaches stays unreachable; only a script added since the index was
  // built still answers as `app:<name>`, broken or not.
  if (cache.entries.some((candidate) => candidate.id === commandId))
    return { _tag: "unknown-tooling", commandId, name } as const;
  const resolved = yield* Effect.result(resolveBunShellScript(appRoot, name));
  const unindexedNames = { primary: commandId, extras: [] };
  if (resolved._tag === "Failure")
    return bunScriptRoute(
      {
        id: commandId,
        summary: "Unavailable script",
        _tag: "Unavailable",
        visibility: "public",
        sourceKind: "bun-script",
        diagnostic: {
          _tag: resolved.failure._tag,
          message: resolved.failure.message,
          remediation: resolved.failure.remediation,
        },
      },
      appRoot,
      cache,
      unindexedNames,
    );
  const script = resolved.success;
  if (script !== undefined) {
    const entry = yield* Effect.fromResult(compileBunShellScriptCommand(script));
    return { ...bunScriptRoute(entry, appRoot, cache, unindexedNames), relativePath: script.relativePath };
  }
  return { _tag: "unknown-tooling", commandId, name } as const;
});

type ToolingCacheMiss = Extract<ToolingRoute, { readonly _tag: "cache-miss" }>;

export const toolingRouteFailure = (route: ToolingCacheMiss, hint?: string): unknown => {
  if (route.reason === "rebuild-failed") return route.error;
  return toolingRouteError(
    hint === undefined ? route : { ...route, remediation: `${route.remediation} ${hint}` },
  );
};

export const toolingRouteError = (
  route: Exclude<ToolingCacheMiss, { readonly reason: "rebuild-failed" }>,
): ToolingCommandUnavailableError =>
  new ToolingCommandUnavailableError({
    message: `Tooling command ${escapeDiagnosticText(route.commandId)} is unavailable (${route.reason}).`,
    commandId: route.commandId,
    tool: route.name,
    reason: route.reason,
    ...(route.staleReason === undefined ? {} : { staleReason: route.staleReason }),
    ...(route.sourcePath === undefined ? {} : { sourcePath: route.sourcePath }),
    remediation: route.remediation,
  });
