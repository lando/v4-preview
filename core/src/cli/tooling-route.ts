import type {
  AppCommandIndexPayload,
  CommandIndexEntry,
  DisabledCommandIndexEntry,
  ReadyCommandIndexEntry,
  UnavailableCommandIndexEntry,
} from "@lando/engine/cache/command-index";
import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { resolveCommandNamespace } from "@lando/engine/commands/ownership";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { canonicalIdFromRelativePath } from "@lando/landofile/bun-sh-discovery";
import type { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { BUILT_IN_COMMAND_FACTS } from "./built-in-command-facts";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import type { TypeableName } from "./cold-help";
import type { PluginCommandRow } from "./plugin-command-catalog";
import type { HelpTokenResolution } from "./token-resolution";
import type { ToolingMetadataStatus, ToolingRebuildFailure } from "./tooling-cache-status";

/** The task a token names, if any task could hold it: a bare name, or `app:<name>`. */
export const toolingName = (token: string): string | undefined => {
  if (token.startsWith("-")) return undefined;
  if (token.startsWith("app:")) return token.slice("app:".length) || undefined;
  return token.includes(":") ? undefined : token;
};

/**
 * The id of the task that would own `token` under `policy` if the app had one by that name: the task a
 * `custom` binding names, else `app:<name>` for a bare name, or the `app:` id itself. Undefined when a
 * built-in, a plugin's canonical id outside `app:`, or the dispatcher owns the token whatever tasks the
 * app has; only such a token routes while the app's command index is unavailable.
 */
export const indexDependentTaskId = (
  token: string,
  plugins: ReadonlyArray<Pick<PluginCommandRow, "id" | "pluginName" | "source" | "descriptor">>,
  policy: CommandAliasPolicy | undefined,
): string | undefined => {
  const id = token.startsWith("app:") ? token : `app:${token}`;
  if (id === "app:") return undefined;
  // A binding to a task makes the token that task's, which only the index can route.
  const bound = policy?.custom?.[token];
  const tasks = [id, ...(bound?.startsWith("app:") === true && bound !== id ? [bound] : [])];
  const ownership = resolveCommandNamespace({
    builtIns: BUILT_IN_COMMAND_FACTS,
    tooling: tasks.map((task) => ({ id: task, sourceKind: "tooling" as const })),
    plugins: plugins.map((row) => ({
      id: row.id,
      pluginName: row.pluginName,
      provenance: row.source,
      aliases: commandDescriptorAliases(row.descriptor),
    })),
    policy,
  }).lookup(token);
  return ownership.kind === "command" && ownership.owner.source === "tooling"
    ? ownership.owner.id
    : undefined;
};

/** A plugin command's spellings that still reach it while the app's command index is unavailable. */
export const spellingsRoutedWithoutIndex = (
  tokens: ReadonlyArray<string>,
  metadata: ToolingMetadataStatus | undefined,
  plugins: ReadonlyArray<Pick<PluginCommandRow, "id" | "pluginName" | "source" | "descriptor">>,
  policy: CommandAliasPolicy | undefined,
): ReadonlyArray<string> =>
  metadata?.status === "unavailable"
    ? tokens.filter((token) => indexDependentTaskId(token, plugins, policy) === undefined)
    : tokens;

export type ToolingAvailability =
  | Pick<
      ReadyCommandIndexEntry,
      "_tag" | "input" | "service" | "wrapper" | "runs" | "readsRouteFacts" | "destructive"
    >
  | Pick<DisabledCommandIndexEntry, "_tag" | "source">
  | Pick<UnavailableCommandIndexEntry, "_tag" | "diagnostic">;

type ToolingRouteMetadata = {
  readonly commandId: string;
  readonly name: string;
  readonly summary: string;
  readonly hidden: boolean;
  readonly availability: ToolingAvailability;
  /** The spellings that reach this task, from the command namespace that routed it. */
  readonly names: TypeableName;
  /** How the typed token reached this task, from the same namespace. */
  readonly resolution: HelpTokenResolution;
};

/** The spellings that reach a routed task, and how the typed token reached it. */
export type ToolingReach = Pick<ToolingRouteMetadata, "names" | "resolution">;

/**
 * The effective alias policy that routed a token to a built-in, so help on the same invocation names
 * the built-in by exactly the spellings dispatch routes, without reading the policy again.
 */
export interface RoutedAliasPolicy {
  readonly policy: CommandAliasPolicy | undefined;
}

export type ToolingRoute =
  | { readonly _tag: "not-tooling" }
  | {
      readonly _tag: "built-in";
      readonly commandId: string;
      readonly entry: BuiltInCommandEntry;
      readonly resolution: HelpTokenResolution;
      /** Absent when routing read no app policy, as for a fixed or reserved name. */
      readonly routedPolicy?: RoutedAliasPolicy;
    }
  | {
      readonly _tag: "plugin";
      readonly commandId: string;
      /** The token that loads the plugin command, which a binding may have replaced. */
      readonly token: string;
      readonly resolution: HelpTokenResolution;
    }
  | { readonly _tag: "alias-disabled"; readonly token: string }
  | {
      readonly _tag: "cache-miss";
      readonly reason: "missing-cache" | "stale-cache" | "invalid-cache";
      readonly staleReason?: ToolingCommandUnavailableError["staleReason"];
      readonly sourcePath?: string;
      readonly commandId: string;
      readonly name: string;
      readonly remediation: string;
    }
  | {
      readonly _tag: "cache-miss";
      readonly reason: "rebuild-failed";
      readonly sourcePath: string;
      readonly commandId: string;
      readonly name: string;
      readonly error: ToolingRebuildFailure;
    }
  | {
      readonly _tag: "unknown-tooling";
      readonly commandId: string;
      readonly name: string;
    }
  | (ToolingRouteMetadata & { readonly _tag: "tooling" })
  | (ToolingRouteMetadata & {
      readonly _tag: "bun-script";
      readonly appRoot: string;
      readonly relativePath?: string;
    });

/** How a token reached a built-in, and the app policy that routed it, for help to explain. */
export type BuiltInReach = Pick<
  Extract<ToolingRoute, { readonly _tag: "built-in" }>,
  "resolution" | "routedPolicy"
>;

export type NormalizedToolingRoute = Extract<ToolingRoute, { readonly _tag: "tooling" | "bun-script" }>;

export const toolingAvailability = (entry: CommandIndexEntry): ToolingAvailability => {
  switch (entry._tag) {
    case "Ready":
      return {
        _tag: "Ready",
        input: entry.input,
        ...(entry.service === undefined ? {} : { service: entry.service }),
        ...(entry.wrapper === undefined ? {} : { wrapper: entry.wrapper }),
        ...(entry.runs === undefined ? {} : { runs: entry.runs }),
        ...(entry.readsRouteFacts === undefined ? {} : { readsRouteFacts: entry.readsRouteFacts }),
        ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
      };
    case "Disabled":
      return { _tag: "Disabled", source: entry.source };
    case "Unavailable":
      return { _tag: "Unavailable", diagnostic: entry.diagnostic };
    default:
      return entry satisfies never;
  }
};

export const normalizedToolingRoute = (
  entry: CommandIndexEntry,
  reach: ToolingReach,
): Extract<ToolingRoute, { readonly _tag: "tooling" }> => ({
  availability: toolingAvailability(entry),
  hidden: entry.visibility === "internal",
  _tag: "tooling" as const,
  commandId: entry.id,
  name: entry.id.startsWith("app:") ? entry.id.slice("app:".length) : entry.id,
  summary: entry.summary,
  ...reach,
});

export const bunScriptRoute = (
  entry: CommandIndexEntry,
  appRoot: string,
  cache: AppCommandIndexPayload,
  reach: ToolingReach,
): Extract<ToolingRoute, { readonly _tag: "bun-script" }> => {
  const relativePath = cache.sourceScripts?.find(
    (script) => canonicalIdFromRelativePath(script.relativePath)?.id === entry.id,
  )?.relativePath;
  return {
    ...normalizedToolingRoute(entry, reach),
    _tag: "bun-script",
    appRoot,
    ...(relativePath === undefined ? {} : { relativePath }),
  };
};

export const toolingVersionRequested = (route: ToolingRoute, argv: ReadonlyArray<string>): boolean => {
  switch (route._tag) {
    case "tooling":
    case "bun-script":
      if (argv.length !== 1 || argv[0] !== "--version") return false;
      switch (route.availability._tag) {
        case "Ready":
          return (
            !route.availability.wrapper &&
            !route.availability.input.flags.some((flag) => flag.name === "version")
          );
        case "Disabled":
        case "Unavailable":
          return false;
        default:
          return route.availability satisfies never;
      }
    case "not-tooling":
    case "built-in":
    case "plugin":
    case "alias-disabled":
    case "cache-miss":
    case "unknown-tooling":
      return false;
    default:
      return route satisfies never;
  }
};

export const toolingCanBeWrapper = ({ _tag, availability }: NormalizedToolingRoute): boolean =>
  _tag === "tooling" &&
  availability._tag === "Ready" &&
  availability.destructive === undefined &&
  availability.input.flags.length === 0 &&
  availability.input.args.length === 0 &&
  availability.input.acceptsArguments &&
  availability.runs?.kind === "commands" &&
  availability.runs.steps === 1;
