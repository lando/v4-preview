import { ToolingDisabledError } from "@lando/sdk/errors";
import { Effect, Exit } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { CliInvocation } from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { type BuiltInCommandEntry, resolveBuiltInCommand } from "./built-in-command-registry";
import { flagDefinitionsForCommand } from "./compiled-argv";
import { preCommandOutputMode } from "./failure-output";
import { nonePolicy, specOwnerPolicy, specTailFor } from "./flag-claims";
import { hostProxyDenied } from "./host-proxy/call-context";
import { interruptOnAbort } from "./interrupt-on-abort";
import type { InvocationHead } from "./invocation";
import type {
  InvocationOwner,
  LoadedPluginRow,
  ResolvedPluginRow,
  ToolingRefusal,
} from "./invocation-owner-policy";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
import { canonicalResolution, tokenResolution } from "./token-resolution";
import { type ToolingRoute, resolveToolingRoute } from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";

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
      argv: (await import("./failure-payload-stdout")).staticCommandTailGlobals(input.rawArgv, input.head),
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
    ).pipe(Effect.provideService(CliInvocation, input.context)),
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
  if (registered !== undefined && registered.spec.id === token) {
    return { kind: "built-in", entry: registered, resolution: canonicalResolution(token) };
  }
  const builtInAliasOwner = (entry: BuiltInCommandEntry): InvocationOwner => ({
    kind: "built-in",
    entry,
    resolution:
      reserved.kind === "command"
        ? tokenResolution(token, reserved)
        : { typed: token, kind: "alias", fixed: false },
  });

  // A lead that already selects an unusable mode fails before routing, which
  // may import plugin modules to rebuild the command index.
  if (input.head.headGlobals.length > 0 && (await input.precheckLeadingFlags(input.head.headGlobals)))
    return "handled";

  // A reserved name no registered built-in answers yet (`create`, an unknown `scratch:*`) is nobody's:
  // no app discovery, no index read, and no task or plugin takes it.
  if (reserved.kind === "reserved" && reserved.reason === "reserved-name") return { kind: "unknown", token };

  // Flags and Lando's namespace heads never route as tooling.
  const dispatcherOwned =
    reserved.kind === "reserved" && (reserved.reason === "flag" || reserved.reason === "namespace");
  let route: ToolingRoute | undefined;
  if (!dispatcherOwned) {
    const resolution = await resolveToolingRouteExit(token, input, registered);
    if (resolution._tag === "Failure") {
      // Version and config repair remain available even when app alias metadata cannot be read.
      if (
        resolution.failure._tag === "ConfigError" &&
        (registered?.spec.id === "meta:config" || registered?.spec.id === "meta:version")
      )
        return builtInAliasOwner(registered);
      return {
        kind: "route-failure",
        failure: resolution.failure,
        policy:
          registered !== undefined && specTailFor(registered.spec) === "command"
            ? specOwnerPolicy(registered.spec, flagDefinitionsForCommand(registered.spec))
            : nonePolicy(false),
      };
    }
    route = resolution.success;
  }

  // Host-proxy admission: only a built-in may own the token, decided before any plugin code loads.
  if (input.hostProxy && route !== undefined && route._tag !== "built-in") {
    throw hostProxyDenied("cli:route");
  }

  // A route that does not claim the token leaves a built-in alias (bun, x, run)
  // as the owner; a failed route still renders its own diagnostic.
  if (route?._tag === "built-in")
    return { kind: "built-in", entry: route.entry, resolution: route.resolution };
  if (route === undefined || route._tag === "not-tooling" || route._tag === "cache-miss") {
    if (registered !== undefined) return builtInAliasOwner(registered);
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
