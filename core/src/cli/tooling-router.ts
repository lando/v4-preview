import { compileBunShellScriptCommand } from "@lando/engine/cache/command-compiler";
import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import { type CommandAliasPolicy, mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import {
  type TokenOwnership,
  aliasDisabledByPolicy,
  resolveCommandNamespace,
} from "@lando/engine/commands/ownership";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { resolveBunShellScript } from "@lando/landofile/bun-sh-script";
import { findAppRoot } from "@lando/landofile/discovery";
import {
  type BunShellScriptEmptyError,
  type BunShellScriptFrontMatterError,
  type CacheError,
  type CommandAliasConflictError,
  type CommandAliasTargetError,
  type CommandAliasUnresolvedError,
  type ConfigError,
  type LandofileFormConflictError,
  type NotImplementedError,
  ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { listPluginRows, routeByOwnership } from "./alias-route";
import { BUILT_IN_COMMAND_FACTS, builtInCommandNamespace } from "./built-in-command-facts";
import { builtInCommandEntries, resolveBuiltInCommand } from "./built-in-command-registry";
import { commandNames } from "./cold-help";
import {
  type CommandCatalog,
  buildCommandCatalog,
  commandView,
  indexCommandView,
  indexedAppAliasPolicy,
} from "./command-catalog";
import type { PluginCommandCatalog, PluginCommandRow } from "./plugin-command-catalog";
import { aliasIntent } from "./routed-alias-policy";
import type { HelpTokenResolution } from "./token-resolution";
import { canonicalResolution, tokenResolution } from "./token-resolution";
import { toolingCacheRecovery } from "./tooling-cache-status";
import { commandIndexRoots, readCliAppCommandCache } from "./tooling-command-cache";
import {
  type ToolingRoute,
  bunScriptRoute,
  indexDependentTaskId,
  normalizedToolingRoute,
  toolingName,
} from "./tooling-route";
import { routeUnindexedToken } from "./unindexed-alias-route";

export {
  type NormalizedToolingRoute,
  type ToolingRoute,
  toolingVersionRequested,
} from "./tooling-route";

export interface ResolveToolingRouteOptions {
  readonly cwd?: string;
  readonly cacheRoot?: string;
  readonly rebuild?: boolean;
  /** Allow the slow-rebuild stderr notice; callers that resolve before output modes are set decide here. */
  readonly rebuildNotice?: boolean;
  /** The invocation's plugin catalog; routing never acquires a second one. */
  readonly catalog?: PluginCommandCatalog;
}

const BUILT_IN_IDS: ReadonlySet<string> = new Set(BUILT_IN_COMMAND_FACTS.ids);
/** Whether `id` is a built-in's canonical id, such as `app:start`, rather than a task's. */
const isBuiltInId = (id: string): boolean => BUILT_IN_IDS.has(id);

/** The command an active `custom` binding gives `token`, if any. */
const boundTarget = (token: string, policy: CommandAliasPolicy | undefined): string | undefined =>
  policy?.enabled === false ? undefined : policy?.custom?.[token];

/**
 * What a token comes to while the app's index isn't fresh, under `policy`, the global policy layered with
 * the app policy the last index recorded: a built-in still runs it only when that policy gives it the token and
 * no task named by or bound to the token could hold it; a disabled alias stays disabled. Otherwise
 * `route` is undefined and `task` names the task that could own it, which only the index can route.
 * With `plugins`, a token the policy binds to a plugin command routes there: a `custom` binding claims
 * a token before any task's own name. `globalBuiltIn` says the global policy alone would hand the token
 * to a built-in.
 */
export const lastKnownOwnership = (
  token: string,
  policy: CommandAliasPolicy | undefined,
  globalPolicy: CommandAliasPolicy | undefined,
  plugins: ReadonlyArray<PluginCommandRow> = [],
): {
  readonly route?: Extract<ToolingRoute, { readonly _tag: "built-in" | "alias-disabled" | "plugin" }>;
  readonly task?: string;
  readonly globalBuiltIn: boolean;
} => {
  const id = token.startsWith("app:") ? token : `app:${token}`;
  const bound = boundTarget(token, policy);
  const boundTask = bound?.startsWith("app:") === true && !isBuiltInId(bound) ? [bound] : [];
  const tasks = [...new Set([id, ...boundTask])];
  const known = resolveCommandNamespace({
    builtIns: BUILT_IN_COMMAND_FACTS,
    tooling: tasks.map((task) => ({ id: task, sourceKind: "tooling" as const })),
    plugins: plugins.map((row) => ({
      id: row.id,
      pluginName: row.pluginName,
      provenance: row.source,
      aliases: commandDescriptorAliases(row.descriptor),
    })),
    ...(policy === undefined ? {} : { policy }),
  }).lookup(token);
  const global = builtInCommandNamespace(globalPolicy).lookup(token);
  const globalBuiltIn = global.kind === "command";
  if (known.kind === "command") {
    if (known.owner.source === "tooling") return { task: known.owner.id, globalBuiltIn };
    if (known.owner.source === "plugin")
      return {
        route: {
          _tag: "plugin",
          commandId: known.owner.id,
          token,
          resolution: tokenResolution(token, known, policy),
        },
        globalBuiltIn,
      };
    const entry = resolveBuiltInCommand(known.owner.id);
    if (known.owner.source === "built-in" && entry !== undefined)
      return {
        route: {
          _tag: "built-in",
          commandId: entry.id,
          entry,
          resolution: tokenResolution(token, known, policy),
          routedPolicy: { policy },
        },
        globalBuiltIn,
      };
  }
  if (known.kind === "alias-disabled") return { route: { _tag: "alias-disabled", token }, globalBuiltIn };
  return { globalBuiltIn };
};

/** A reserved or fixed built-in alias has the same owner under every alias policy. */
export const fixedBuiltInRoute = (
  token: string,
  match: TokenOwnership = builtInCommandNamespace().lookup(token),
): Extract<ToolingRoute, { readonly _tag: "built-in" }> | undefined => {
  if (match.kind !== "command" || (match.spelling !== "reserved" && match.spelling !== "fixed"))
    return undefined;
  const entry = resolveBuiltInCommand(match.owner.id);
  if (entry === undefined) return undefined;
  return {
    _tag: "built-in",
    commandId: entry.id,
    entry,
    resolution: tokenResolution(token, match, undefined),
  };
};

export const resolveToolingRoute = Effect.fnUntraced(function* (
  token: string | undefined,
  options: ResolveToolingRouteOptions = {},
): Effect.fn.Return<
  ToolingRoute,
  | CacheError
  | ConfigError
  | LandofileFormConflictError
  | CommandAliasConflictError
  | CommandAliasTargetError
  | BunShellScriptEmptyError
  | BunShellScriptFrontMatterError
  | NotImplementedError
  | CommandAliasUnresolvedError
> {
  if (token === undefined) return { _tag: "not-tooling" } as const;
  if (builtInCommandEntries.some((entry) => entry.id === token)) return { _tag: "not-tooling" } as const;
  // Flags are never tooling tokens; bail before app-root/cache so enabled:false
  // and `excludes` lists cannot capture --help/-h/--version/-V/-v.
  if (token.startsWith("-")) return { _tag: "not-tooling" } as const;
  // A reserved built-in name (`run`, `scratch`, `scratch:*`, `global:*`, `init`, `create`) and a fixed alias (`start`
  // for `app:start`) are their built-in's under every alias policy, so they route before any app
  // discovery, index read, or Landofile read.
  const unmovable = builtInCommandNamespace().lookup(token);
  const fixed = fixedBuiltInRoute(token, unmovable);
  if (fixed !== undefined) return fixed;
  // A reserved name no registered built-in answers (an unknown `scratch:*`) is nobody's.
  if (unmovable.kind === "reserved" && unmovable.reason === "reserved-name")
    return { _tag: "not-tooling" } as const;
  const name = toolingName(token);

  const globalPolicy = options.catalog?.globalAliasPolicy;
  // The invocation, not the process, says where the command runs: in-process hosts never chdir.
  const invocation = yield* CliInvocation;
  const cwd = options.cwd ?? invocation.cwd;
  const roots = yield* commandIndexRoots(cwd, invocation.env, invocation.coldConfig);
  const appRoot = roots === undefined ? undefined : yield* findAppRoot(cwd);
  if (roots === undefined || appRoot === undefined) {
    // Outside an app only the global alias policy can move a token off its built-in.
    if (globalPolicy === undefined) return { _tag: "not-tooling" } as const;
    const routed = yield* routeByOwnership(token, commandView(null, globalPolicy), options);
    return routed ?? ({ _tag: "not-tooling" } as const);
  }

  const builtInAlias = resolveBuiltInCommand(token);
  const readIndex = (rebuild: boolean) =>
    readCliAppCommandCache({
      cwd: appRoot,
      roots,
      rebuild: options.rebuild !== false && rebuild,
      ...(options.rebuildNotice === undefined ? {} : { rebuildNotice: options.rebuildNotice }),
      ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
    }).pipe(
      // A built-in owns its Landofile policy (teardown tolerates the conflict, start reports it),
      // so only a tooling token fails here.
      Effect.catchTag("LandofileFormConflictError", (error) =>
        builtInAlias === undefined ? Effect.fail(error) : Effect.succeed(null),
      ),
    );
  // The task a binding selected, which a rebuild failure is reported for whatever the token's shape, and
  // the policy that forced the rebuild, which judges what a task could own if the rebuild fails.
  let bound: string | undefined;
  let receipt = yield* readIndex(false);
  const lastKnown = indexedAppAliasPolicy(receipt);
  let rebuildPolicy = indexCommandView(receipt, globalPolicy).policy;
  // A host-proxy call never rebuilds or reads the Landofile, and admits only built-ins: a built-in
  // alias routes by the last index's policy, and anything else stays an index miss the proxy denies.
  if (options.rebuild === false && (receipt === null || receipt.status !== "fresh")) {
    const knownPolicy = indexCommandView(receipt, globalPolicy).policy;
    const known = builtInCommandNamespace(knownPolicy).lookup(token);
    if (known.kind === "command") {
      const entry = resolveBuiltInCommand(known.owner.id);
      if (entry !== undefined)
        return {
          _tag: "built-in",
          commandId: entry.id,
          entry,
          resolution: tokenResolution(token, known, knownPolicy),
          routedPolicy: { policy: knownPolicy },
        } as const;
    }
    if (known.kind === "alias-disabled" && aliasDisabledByPolicy(knownPolicy, token))
      return { _tag: "alias-disabled", token } as const;
  }
  // Never rebuild in front of a built-in: the rebuild's include pinning would run ahead of a command
  // that owns its own Landofile policy. The composed alias policy says whether a built-in owns the token.
  if ((receipt === null || receipt.status !== "fresh") && options.rebuild !== false) {
    const unindexed = yield* routeUnindexedToken({
      token,
      entry: builtInAlias,
      appRoot,
      lastKnown,
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    });
    if (unindexed._tag !== "rebuild") return unindexed;
    bound = unindexed.target;
    rebuildPolicy = unindexed.policy;
    receipt = yield* readIndex(true);
  }
  if (receipt === null || receipt.status !== "fresh") {
    // Without the index, only a token no task could own routes on: a host-proxy call reads no plugins,
    // and admits only the built-ins routed above.
    // The policy that forced the rebuild still decides a token no task could own: a built-in it gives
    // the token to runs, a disabled alias stays disabled, never the global policy alone.
    // A plugin a binding gives the token runs too; a binding the app layer made waits for the index,
    // which validates it.
    const plugins = options.rebuild === false ? [] : yield* listPluginRows(options);
    const appMoved =
      bound !== undefined &&
      aliasIntent(rebuildPolicy, token) !==
        aliasIntent(mergeCommandAliasPolicies(globalPolicy, undefined), token);
    const known = lastKnownOwnership(token, rebuildPolicy, globalPolicy, plugins);
    if (!appMoved && known.route !== undefined) return known.route;
    const commandId = (appMoved ? bound : undefined) ?? indexDependentTaskId(token, plugins, rebuildPolicy);
    if (commandId === undefined) return { _tag: "not-tooling" } as const;
    const selectedName = commandId.startsWith("app:") ? commandId.slice("app:".length) : commandId;
    if (receipt?.status === "rebuild-failed") {
      const { sourcePath, error } = receipt;
      return {
        _tag: "cache-miss",
        reason: "rebuild-failed",
        commandId,
        name: selectedName,
        sourcePath,
        error,
      } as const;
    }
    return {
      _tag: "cache-miss",
      commandId,
      name: selectedName,
      ...toolingCacheRecovery(receipt ?? { status: "missing" }),
    } as const;
  }
  const cache = receipt.payload;
  const view = indexCommandView(receipt, globalPolicy);
  const routeFor = (catalog: CommandCatalog, entry: CommandIndexEntry, resolution: HelpTokenResolution) => {
    const names = commandNames(entry.id, catalog.namespace.command("tooling", entry.id)?.spellings ?? [], {
      taskName: true,
    });
    return entry.sourceKind === "bun-script"
      ? bunScriptRoute(entry, appRoot, cache, { names, resolution })
      : normalizedToolingRoute(entry, { names, resolution });
  };

  const canonicalEntry = cache.entries.find((candidate) => candidate.id === token);
  // The task's own name and colon names are the only spellings a plugin id can take from a task.
  if (canonicalEntry !== undefined)
    return routeFor(
      canonicalEntry.id.slice("app:".length).includes(":")
        ? buildCommandCatalog(yield* listPluginRows(options), view)
        : buildCommandCatalog([], view),
      canonicalEntry,
      canonicalResolution(token),
    );

  const routed = yield* routeByOwnership(token, view, options, (catalog, id, resolution) => {
    const entry = cache.entries.find((candidate) => candidate.id === id);
    return entry === undefined ? ({ _tag: "not-tooling" } as const) : routeFor(catalog, entry, resolution);
  });
  if (routed !== undefined) return routed;
  if (name === undefined) return { _tag: "not-tooling" } as const;
  const commandId = `app:${name}`;
  // An indexed task no spelling reaches stays unreachable; only a script added since the index was
  // built still answers as `app:<name>`, broken or not.
  if (cache.entries.some((candidate) => candidate.id === commandId))
    return { _tag: "unknown-tooling", commandId, name } as const;
  const resolved = yield* Effect.result(resolveBunShellScript(appRoot, name));
  const unindexed = {
    names: { primary: commandId, extras: [] },
    resolution:
      token === commandId
        ? canonicalResolution(token)
        : ({ typed: token, kind: "name", fixed: false } as const),
  };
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
      unindexed,
    );
  const script = resolved.success;
  if (script !== undefined) {
    const entry = yield* Effect.fromResult(compileBunShellScriptCommand(script));
    return { ...bunScriptRoute(entry, appRoot, cache, unindexed), relativePath: script.relativePath };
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
