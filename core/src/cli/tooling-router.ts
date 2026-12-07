import { compileBunShellScriptCommand } from "@lando/engine/cache/command-compiler";
import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { resolveCommandNamespace } from "@lando/engine/commands/ownership";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { resolveBunShellScript } from "@lando/landofile/bun-sh-script";
import { findAppRoot } from "@lando/landofile/discovery";
import {
  type BunShellScriptEmptyError,
  type BunShellScriptFrontMatterError,
  type CacheError,
  type CommandAliasConflictError,
  type CommandAliasTargetError,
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
import { commandAliasRegistrationError } from "./command-alias-policy";
import { type CommandCatalog, buildCommandCatalog, commandView, indexCommandView } from "./command-catalog";
import type { HelpTokenResolution } from "./help-command-descriptor";
import { commandNames } from "./help-names";
import type { PluginCommandCatalog, PluginCommandRow } from "./plugin-command-catalog";
import { canonicalResolution, tokenResolution } from "./token-resolution";
import { toolingCacheRecovery } from "./tooling-cache-status";
import { commandIndexRoots, readCliAppCommandCache } from "./tooling-command-cache";
import { type ToolingRoute, bunScriptRoute, normalizedToolingRoute, toolingName } from "./tooling-route";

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
 * The last known decision for a token while the app's index isn't fresh, listing plugins only when the
 * global policy binds the token to a command outside the app: no task can hold such a token, so it
 * routes now, and a binding to a missing command refuses for that alias alone.
 */
const lastKnownRoute = Effect.fnUntraced(function* (
  token: string,
  receipt: Parameters<typeof indexCommandView>[0],
  globalPolicy: CommandAliasPolicy | undefined,
  options: ResolveToolingRouteOptions,
) {
  const policy = indexCommandView(receipt, globalPolicy).policy;
  const bound = boundTarget(token, policy);
  // A global binding never targets a task, so it routes now: to a built-in, or to a plugin.
  const globalBinding = bound !== undefined && policy?.globalCustom?.includes(token) === true;
  if (!globalBinding || isBuiltInId(bound))
    return { ...lastKnownOwnership(token, policy, globalPolicy), globalBinding };
  const plugins = yield* listPluginRows(options);
  const known = lastKnownOwnership(token, policy, globalPolicy, plugins);
  if (known.route === undefined) {
    const error = commandAliasRegistrationError({
      global: globalPolicy,
      pluginIds: plugins.map((row) => row.id),
      token,
    });
    if (error !== undefined) return yield* Effect.fail(error);
  }
  return { ...known, globalBinding };
});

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
          commandId: entry.spec.id,
          entry,
          resolution: tokenResolution(token, known, policy),
        },
        globalBuiltIn,
      };
  }
  if (known.kind === "alias-disabled") return { route: { _tag: "alias-disabled", token }, globalBuiltIn };
  return { globalBuiltIn };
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
> {
  if (token === undefined) return { _tag: "not-tooling" } as const;
  if (builtInCommandEntries.some((entry) => entry.spec.id === token)) return { _tag: "not-tooling" } as const;
  // Flags are never tooling tokens; bail before app-root/cache so enabled:false
  // and disabled lists cannot capture --help/-h/--version/-V/-v.
  if (token.startsWith("-")) return { _tag: "not-tooling" } as const;
  // A reserved built-in name (`run`, `scratch`, `scratch:*`, `init`, `create`) and a fixed alias (`start`
  // for `app:start`) are their built-in's under every alias policy, so they route before any app
  // discovery, index read, or Landofile read.
  const unmovable = builtInCommandNamespace().lookup(token);
  const unmovableBuiltIn =
    unmovable.kind === "command" && (unmovable.spelling === "reserved" || unmovable.spelling === "fixed")
      ? resolveBuiltInCommand(unmovable.owner.id)
      : undefined;
  if (unmovable.kind === "command" && unmovableBuiltIn !== undefined)
    return {
      _tag: "built-in",
      commandId: unmovableBuiltIn.spec.id,
      entry: unmovableBuiltIn,
      resolution: tokenResolution(token, unmovable, undefined),
    } as const;
  // A reserved name no registered built-in answers (`create`, an unknown `scratch:*`) is nobody's.
  if (unmovable.kind === "reserved" && unmovable.reason === "reserved-name")
    return { _tag: "not-tooling" } as const;
  const name = toolingName(token);

  const globalPolicy = options.catalog?.globalAliasPolicy;
  // The invocation, not the process, says where the command runs: in-process hosts never chdir.
  const invocation = yield* CliInvocation;
  const cwd = options.cwd ?? invocation.cwd;
  const roots = yield* commandIndexRoots(cwd, invocation.env);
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
  // A built-in alias never rebuilds in front of its built-in: the rebuild's include pinning would run
  // ahead of a command that owns its own Landofile policy. Nor does a token a global binding gives a
  // command outside the app, which no task can hold.
  let receipt = yield* readIndex(false);
  if (receipt === null || receipt.status !== "fresh") {
    const known = yield* lastKnownRoute(token, receipt, globalPolicy, options);
    if (known.route !== undefined && (builtInAlias !== undefined || known.globalBinding)) return known.route;
    // A binding moved the alias, or a task may own it: rebuild, then route from the fresh index.
    receipt = yield* readIndex(true);
  }
  if (receipt === null || receipt.status !== "fresh") {
    // The rebuild failed or was skipped: the same last-known decision stands, and a token it leaves to
    // a task fails closed rather than falling back to the built-in the global policy alone names.
    const known = yield* lastKnownRoute(token, receipt, globalPolicy, options);
    if (known.route !== undefined) return known.route;
    // Only a bare name, or a token the global policy alone would give a built-in, waits for a task;
    // anything else (a plugin id, say) is left to the plugins.
    if (name === undefined && !known.globalBuiltIn) return { _tag: "not-tooling" } as const;
    const commandId = known.task ?? `app:${name ?? token}`;
    const taskName = commandId.slice("app:".length);
    if (receipt?.status === "rebuild-failed") {
      const { sourcePath, error } = receipt;
      return {
        _tag: "cache-miss",
        reason: "rebuild-failed",
        commandId,
        name: taskName,
        sourcePath,
        error,
      } as const;
    }
    return {
      _tag: "cache-miss",
      commandId,
      name: taskName,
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
