import type {
  BunShellScriptEmptyError,
  BunShellScriptFrontMatterError,
  CacheError,
  CommandAliasConflictError,
  CommandAliasTargetError,
  CommandAliasUnresolvedError,
  ConfigError,
  LandofileFormConflictError,
  NotImplementedError,
  ToolingDisabledError,
} from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { Effect } from "effect";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import type { OwnerPolicy } from "./command-tokens";
import { flagDefinitionsForCommand } from "./compiled-argv";
import { NO_CLAIMS, nonePolicy, specOwnerPolicy, toolingPolicy } from "./flag-claims";
import type { HelpTokenResolution } from "./help-command-descriptor";
import type { ResolvedPluginCommandRow } from "./plugin-command-catalog";
import type { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import type { BuiltInReach } from "./tooling-route";
import type { NormalizedToolingRoute, ToolingRoute } from "./tooling-router";
import type { unavailableToolingError } from "./tooling-unavailable";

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
export type LoadedPluginRow = ResolvedPluginCommandRow & { readonly spec: ExecutableCommandSpec };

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

const helpClaims: OwnerPolicy["claims"] = (token) =>
  token === "--help" || token === "-h" || token === "--all" ? { takesNext: false } : undefined;

/** The tokens each owner reads after its command name. Pure and synchronous. */
export const ownerPolicy = (owner: InvocationOwner): OwnerPolicy => {
  switch (owner.kind) {
    case "help":
      return { tail: "none", claims: helpClaims, reservedOutput: [] };
    case "built-in":
      return specOwnerPolicy(owner.entry.spec, flagDefinitionsForCommand(owner.entry.spec));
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
