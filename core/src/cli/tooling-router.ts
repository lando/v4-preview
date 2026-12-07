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
  type ConfigError,
  type LandofileFormConflictError,
  type NotImplementedError,
  ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { listPluginRows, routeByOwnership } from "./alias-route";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { builtInCommandEntries, resolveBuiltInCommand } from "./built-in-command-registry";
import { type CommandCatalog, buildCommandCatalog, commandView } from "./command-catalog";
import type { HelpTokenResolution } from "./help-command-descriptor";
import { commandNames } from "./help-names";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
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
      resolution: tokenResolution(token, unmovable),
    } as const;
  // A reserved name no registered built-in answers (`create`, an unknown `scratch:*`) is nobody's.
  if (unmovable.kind === "reserved" && unmovable.reason === "reserved-name")
    return { _tag: "not-tooling" } as const;
  const name = toolingName(token);

  // The invocation, not the process, says where the command runs: in-process hosts never chdir.
  const invocation = yield* CliInvocation;
  const cwd = options.cwd ?? invocation.cwd;
  const roots = yield* commandIndexRoots(cwd, invocation.env);
  if (roots === undefined) return { _tag: "not-tooling" } as const;
  const appRoot = yield* findAppRoot(cwd);
  if (appRoot === undefined) return { _tag: "not-tooling" } as const;

  const builtInAlias = resolveBuiltInCommand(token);
  const receipt = yield* readCliAppCommandCache({
    cwd: appRoot,
    roots,
    // A non-fresh index already yields to a built-in alias below; rebuilding first would only run
    // app compile side effects (include pinning) ahead of a command that owns its own policy.
    rebuild: options.rebuild !== false && builtInAlias === undefined,
    ...(options.rebuildNotice === undefined ? {} : { rebuildNotice: options.rebuildNotice }),
    ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
  }).pipe(
    // A built-in owns its Landofile policy (teardown tolerates the conflict, start reports it),
    // so only a tooling token fails here.
    Effect.catchTag("LandofileFormConflictError", (error) =>
      builtInAlias === undefined ? Effect.fail(error) : Effect.succeed(null),
    ),
  );
  if (receipt === null || receipt.status !== "fresh") {
    if (builtInAlias !== undefined) {
      const owner = builtInCommandNamespace().lookup(token);
      return {
        _tag: "built-in",
        commandId: builtInAlias.spec.id,
        entry: builtInAlias,
        resolution:
          owner.kind === "command"
            ? tokenResolution(token, owner)
            : { typed: token, kind: "alias", fixed: false },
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
  const view = commandView(cache);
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
