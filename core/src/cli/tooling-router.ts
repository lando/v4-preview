import { compileBunShellScriptCommand } from "@lando/engine/cache/command-compiler";
import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import { mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import { reservedToolingNameOwner } from "@lando/engine/commands/ownership";
import { resolveBunShellScript } from "@lando/landofile/bun-sh-script";
import { findAppRoot } from "@lando/landofile/discovery";
import {
  type BunShellScriptEmptyError,
  type BunShellScriptFrontMatterError,
  type CacheError,
  type CommandAliasConflictError,
  type CommandAliasTargetError,
  type CommandAliasUnresolvedError,
  type LandofileFormConflictError,
  type NotImplementedError,
  ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { listPluginRows, routeByOwnership, routeUnindexedToken } from "./alias-route";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { builtInCommandEntries, resolveBuiltInCommand } from "./built-in-command-registry";
import { type CommandCatalog, buildCommandCatalog, commandView } from "./command-catalog";
import { escapeDiagnosticText } from "./diagnostic-text";
import { commandNames } from "./help-names";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
import { toolingCacheRecovery } from "./tooling-cache-status";
import { readCliAppCommandCache } from "./tooling-command-cache";
import { type ToolingRoute, bunScriptRoute, normalizedToolingRoute } from "./tooling-route";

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

export const toolingName = (token: string): string | undefined => {
  if (token.startsWith("-")) return undefined;
  if (token.startsWith("app:")) return token.slice("app:".length) || undefined;
  return token.includes(":") ? undefined : token;
};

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
  | CommandAliasUnresolvedError
> {
  if (token === undefined) return { _tag: "not-tooling" } as const;
  if (builtInCommandEntries.some((entry) => entry.spec.id === token)) return { _tag: "not-tooling" } as const;
  // Flags are never tooling tokens; bail before app-root/cache so enabled:false
  // and disabled lists cannot capture --help/-h/--version/-V/-v.
  if (token.startsWith("-")) return { _tag: "not-tooling" } as const;
  // A reserved built-in name (`run`, `scratch`, `scratch:*`, `init`, `create`) is its built-in's under
  // every alias policy, so it routes before any app discovery, index read, or Landofile read.
  const reserved = reservedToolingNameOwner(token) !== undefined;
  const reservedBuiltIn = reserved ? resolveBuiltInCommand(token) : undefined;
  if (reservedBuiltIn !== undefined)
    return { _tag: "built-in", commandId: reservedBuiltIn.spec.id, entry: reservedBuiltIn } as const;
  const name = toolingName(token);

  const globalPolicy = options.catalog?.globalAliasPolicy;
  // The invocation, not the process, says where the command runs: in-process hosts never chdir.
  const appRoot = yield* findAppRoot(options.cwd ?? (yield* CliInvocation).cwd);
  if (appRoot === undefined) {
    // Outside an app only the global alias policy can move a token off its built-in.
    if (globalPolicy === undefined) return { _tag: "not-tooling" } as const;
    const routed = yield* routeByOwnership(token, commandView(null, globalPolicy), options);
    return routed ?? ({ _tag: "not-tooling" } as const);
  }

  const builtInAlias = resolveBuiltInCommand(token);
  const readIndex = (rebuild: boolean) =>
    readCliAppCommandCache({
      cwd: appRoot,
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
  // The command a rebuild failure is reported for: the task a binding selected, else the token's own.
  let selected = name === undefined ? undefined : `app:${name}`;
  let receipt = yield* readIndex(false);
  const lastKnown = receipt?.status === "stale" ? receipt.aliasPolicy : undefined;
  // A host-proxy call never rebuilds or reads the Landofile, and admits only built-ins: a built-in
  // alias routes by the last index's policy, and anything else stays an index miss the proxy denies.
  if (options.rebuild === false && (receipt === null || receipt.status !== "fresh")) {
    const known = builtInCommandNamespace(mergeCommandAliasPolicies(globalPolicy, lastKnown)).lookup(token);
    if (known.kind === "command") {
      const entry = resolveBuiltInCommand(known.owner.id);
      if (entry !== undefined) return { _tag: "built-in", commandId: entry.spec.id, entry } as const;
    }
    if (known.kind === "alias-disabled") return { _tag: "alias-disabled", token } as const;
  }
  // Never rebuild in front of a built-in: the rebuild's include pinning would run ahead of a command
  // that owns its own Landofile policy. The composed alias policy says whether a built-in owns the token.
  if (
    (receipt === null || receipt.status !== "fresh") &&
    // No policy moves a reserved name, so only a reserved script or task can be left to answer it.
    !reserved &&
    options.rebuild !== false
  ) {
    const unindexed = yield* routeUnindexedToken({
      token,
      entry: builtInAlias,
      appRoot,
      lastKnown,
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    });
    if (unindexed._tag !== "rebuild") return unindexed;
    selected = unindexed.target ?? selected;
    receipt = yield* readIndex(true);
  }
  if (receipt === null || receipt.status !== "fresh") {
    if (selected === undefined) return { _tag: "not-tooling" } as const;
    const commandId = selected;
    const selectedName = selected.startsWith("app:") ? selected.slice("app:".length) : selected;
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
