import { PendingProjectApprovals } from "@lando/engine/project-approval/store";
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
  ToolingDisabledError,
} from "@lando/sdk/errors";
import { Effect, Exit } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { type BuiltInCommandEntry, resolveBuiltInCommand } from "./built-in-command-registry";
import { flagDefinitionsForCommand } from "./command-input";
import type { ResolvedPluginCommandSpec } from "./event-command-target";
import { preCommandOutputMode, staticCommandTailGlobals } from "./failure-output";
import { hostProxyDenied } from "./host-proxy/call-context";
import { interruptOnAbort } from "./interrupt-on-abort";
import {
  HELP_POLICY,
  type InvocationHead,
  NO_CLAIMS,
  type OwnerPolicy,
  nonePolicy,
  specOwnerPolicy,
  specTailFor,
  toolingPolicy,
} from "./invocation-parse";
import type { PluginCommandCatalog, ResolvedPluginCommandRow } from "./plugin-command-catalog";
import type { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import type { HelpTokenResolution } from "./token-resolution";
import { canonicalResolution, tokenResolution } from "./token-resolution";
import type { BuiltInReach } from "./tooling-route";
import {
  type NormalizedToolingRoute,
  type ToolingRoute,
  fixedBuiltInRoute,
  resolveToolingRoute,
} from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";

export type ToolingRefusal =
  | NonNullable<Effect.Success<ReturnType<typeof unavailableToolingError>>>
  | ToolingDisabledError;

type AliasResolutionFailure =
  | CacheError
  | ConfigError
  | LandofileFormConflictError
  | CommandAliasConflictError
  | CommandAliasTargetError
  | CommandAliasUnresolvedError
  | BunShellScriptEmptyError
  | BunShellScriptFrontMatterError
  | NotImplementedError;

type UnavailablePluginRow = { readonly unavailable: PluginCommandDiagnostic };
export type ResolvedPluginRow = ResolvedPluginCommandRow | UnavailablePluginRow;
export type LoadedPluginRow = ResolvedPluginCommandRow & { readonly spec: ResolvedPluginCommandSpec };

/** Who owns the token typed as the command name, decided once per invocation. */
export type InvocationOwner =
  | { readonly kind: "none" }
  | { readonly kind: "help" }
  | ({
      readonly kind: "built-in";
      readonly entry: BuiltInCommandEntry;
    } & BuiltInReach)
  | {
      readonly kind: "tooling";
      readonly route: NormalizedToolingRoute;
      readonly refusal?: ToolingRefusal;
    }
  | {
      readonly kind: "plugin";
      readonly token: string;
      readonly row: LoadedPluginRow;
      readonly resolution: HelpTokenResolution;
    }
  | {
      readonly kind: "plugin-unloaded";
      readonly token: string;
      readonly row: ResolvedPluginRow;
    }
  | {
      readonly kind: "cache-miss";
      readonly token: string;
      readonly route: Extract<ToolingRoute, { readonly _tag: "cache-miss" }>;
    }
  | { readonly kind: "alias-disabled"; readonly token: string }
  | { readonly kind: "route-failure"; readonly failure: AliasResolutionFailure; readonly policy: OwnerPolicy }
  | { readonly kind: "unknown"; readonly token: string };

/** The tokens each owner reads after its command name. Pure and synchronous. */
export const ownerPolicy = (owner: InvocationOwner): OwnerPolicy => {
  switch (owner.kind) {
    case "help":
      return HELP_POLICY;
    case "built-in":
      return specOwnerPolicy(owner.entry.meta, flagDefinitionsForCommand(owner.entry.meta));
    case "plugin":
      return specOwnerPolicy(owner.row.spec, pluginFlagDefinitions(owner.row.spec));
    case "plugin-unloaded":
      return { tail: "all", claims: NO_CLAIMS, reservedOutput: [] };
    case "tooling":
      if (owner.refusal !== undefined) return nonePolicy(false);
      switch (owner.route.availability._tag) {
        case "Ready":
          return toolingPolicy(owner.route.availability.input, {
            ...(owner.route.availability.wrapper === true ? { wrapper: true as const } : {}),
            ...(owner.route.availability.destructive === true ? { destructive: true as const } : {}),
          });
        case "Disabled":
        case "Unavailable":
          return nonePolicy(false);
        default:
          return owner.route.availability satisfies never;
      }
    case "none":
    case "cache-miss":
    case "alias-disabled":
    case "unknown":
      return { tail: "none", claims: NO_CLAIMS, reservedOutput: [] };
    case "route-failure":
      return owner.policy;
    default:
      return owner satisfies never;
  }
};

export interface ResolveInvocationOwnerInput {
  readonly head: InvocationHead;
  readonly rawArgv: ReadonlyArray<string>;
  readonly catalog: PluginCommandCatalog;
  readonly context: CliInvocationContext;
  readonly hostProxy: boolean;
  readonly configRenderer?: string | undefined;
  readonly signal?: AbortSignal;
  /** Runs the selection chain over leading Lando flags; true when it rendered a failure. */
  readonly precheckLeadingFlags: (globals: ReadonlyArray<string>) => Promise<boolean>;
  readonly beforeToolingRoute?: () => Promise<void>;
}

const isLoadedRow = (row: ResolvedPluginRow | undefined): row is LoadedPluginRow =>
  row !== undefined && !("unavailable" in row) && row.spec !== undefined;

const resolveToolingRouteExit = async (
  token: string,
  input: ResolveInvocationOwnerInput,
  registered: BuiltInCommandEntry | undefined,
) => {
  const rebuildNotice =
    registered === undefined &&
    preCommandOutputMode({
      argv: staticCommandTailGlobals(input.rawArgv, input.head),
      env: input.context.env,
      configRenderer: input.configRenderer,
    }).rendererMode !== "json";
  const exit = await Effect.runPromiseExit(
    interruptOnAbort(
      Effect.result(
        resolveToolingRoute(token, {
          catalog: input.catalog,
          // A host-proxy child reads the app's alias policy but never rebuilds the index.
          rebuild: !input.hostProxy,
          // Output modes are not resolved yet; machine-output argv/env still silences the notice.
          rebuildNotice,
        }),
      ),
      input.signal,
    ).pipe(
      Effect.provideService(CliInvocation, input.context),
      Effect.provideService(PendingProjectApprovals, input.context.heldProjectApprovals),
    ),
  );
  if (Exit.isFailure(exit)) throw exit.cause;
  return exit.value;
};

const pluginTokenFor = (
  route: ToolingRoute | undefined,
  fallbackToken: string,
  hostProxy: boolean,
): string | undefined => {
  if (hostProxy) return undefined;
  if (route === undefined) return fallbackToken;
  switch (route._tag) {
    case "plugin":
      return route.token;
    case "unknown-tooling":
    case "not-tooling":
      return fallbackToken;
    case "built-in":
    case "tooling":
    case "bun-script":
    case "cache-miss":
    case "alias-disabled":
      return undefined;
    default:
      return route satisfies never;
  }
};

/**
 * Resolve the one owner of this invocation in routing order: canonical
 * built-in, leading-flag pre-check, guarded routing, host-proxy admission
 * before any plugin row loads, then the built-in alias and plugin fallbacks.
 */
export const resolveInvocationOwner = async (
  input: ResolveInvocationOwnerInput,
): Promise<InvocationOwner | "handled"> => {
  const token = input.head.commandId;
  if (token === undefined) return { kind: "none" };
  const reserved = builtInCommandNamespace().lookup(token);
  if (reserved.kind === "reserved" && reserved.reason === "help") return { kind: "help" };

  const registered = resolveBuiltInCommand(token);
  if (registered !== undefined && registered.id === token) {
    return { kind: "built-in", entry: registered, resolution: canonicalResolution(token) };
  }
  // The global policy decides an alias no route claimed, as it does everywhere else.
  const globalAliasOwner = (): Extract<InvocationOwner, { readonly kind: "built-in" }> | undefined => {
    const globalPolicy = input.catalog.globalAliasPolicy;
    const owner = builtInCommandNamespace(globalPolicy).lookup(token);
    const alias = owner.kind === "command" ? resolveBuiltInCommand(owner.owner.id) : undefined;
    return owner.kind === "command" && alias !== undefined
      ? { kind: "built-in", entry: alias, resolution: tokenResolution(token, owner, globalPolicy) }
      : undefined;
  };

  // A lead that already selects an unusable mode fails before routing, which
  // may import plugin modules to rebuild the command index.
  if (input.head.headGlobals.length > 0 && (await input.precheckLeadingFlags(input.head.headGlobals)))
    return "handled";

  // A reserved name no registered built-in answers yet (an unknown `scratch:*`) is nobody's:
  // no app discovery, no index read, and no task or plugin takes it.
  if (reserved.kind === "reserved" && reserved.reason === "reserved-name") return { kind: "unknown", token };

  // Flags and Lando's namespace heads never route as tooling.
  const dispatcherOwned =
    reserved.kind === "reserved" && (reserved.reason === "flag" || reserved.reason === "namespace");
  let route: ToolingRoute | undefined = fixedBuiltInRoute(token, reserved);
  if (!dispatcherOwned && route === undefined) {
    await input.beforeToolingRoute?.();
    const resolution = await resolveToolingRouteExit(token, input, registered);
    if (resolution._tag === "Failure") {
      // Version and config repair remain available even when app alias metadata cannot be read.
      const owner = resolution.failure._tag === "ConfigError" ? globalAliasOwner() : undefined;
      if (owner !== undefined && (owner.entry.id === "meta:config" || owner.entry.id === "meta:version"))
        return owner;
      // A failed route still splits the tail as the command the token names would.
      const entry = (owner ?? globalAliasOwner())?.entry;
      return {
        kind: "route-failure",
        failure: resolution.failure,
        policy:
          entry !== undefined && specTailFor(entry.meta) === "command"
            ? specOwnerPolicy(entry.meta, flagDefinitionsForCommand(entry.meta))
            : nonePolicy(false),
      };
    }
    route = resolution.success;
  }

  // Host-proxy admission: only a built-in may own the token, decided before any plugin code loads.
  if (input.hostProxy && route !== undefined && route._tag !== "built-in") {
    throw hostProxyDenied("cli:route");
  }

  if (route?._tag === "built-in")
    return {
      kind: "built-in",
      entry: route.entry,
      resolution: route.resolution,
      ...(route.routedPolicy === undefined ? {} : { routedPolicy: route.routedPolicy }),
    };
  if (route === undefined || route._tag === "not-tooling") {
    const owner = globalAliasOwner();
    if (owner !== undefined) return owner;
  }

  if (route?._tag === "tooling" || route?._tag === "bun-script") {
    let refusal: ToolingRefusal | undefined;
    switch (route.availability._tag) {
      case "Ready":
        break;
      case "Disabled":
        refusal = new ToolingDisabledError({
          message: `Tooling command ${route.name} is disabled.`,
          tool: route.name,
          source: route.availability.source,
          remediation: "Enable this task in the app's tooling definition before running it.",
        });
        break;
      case "Unavailable":
        refusal = await Effect.runPromise(unavailableToolingError(route));
        break;
      default:
        return route.availability satisfies never;
    }
    return {
      kind: "tooling",
      route,
      ...(refusal === undefined ? {} : { refusal }),
    };
  }
  if (route?._tag === "alias-disabled") return { kind: "alias-disabled", token: route.token };
  if (route?._tag === "cache-miss") return { kind: "cache-miss", token, route };

  const pluginToken = pluginTokenFor(route, token, input.hostProxy);
  if (pluginToken !== undefined) {
    const row = await input.catalog.resolve(pluginToken);
    if (row !== undefined) {
      if (isLoadedRow(row) && row.loadError === undefined) {
        return {
          kind: "plugin",
          token: pluginToken,
          row,
          resolution: route?._tag === "plugin" ? route.resolution : row.resolution,
        };
      }
      return { kind: "plugin-unloaded", token: pluginToken, row };
    }
  }
  return { kind: "unknown", token };
};
