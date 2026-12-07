import type {
  AppCommandIndexPayload,
  CommandIndexEntry,
  DisabledCommandIndexEntry,
  ReadyCommandIndexEntry,
  UnavailableCommandIndexEntry,
} from "@lando/engine/cache/command-index";
import { canonicalIdFromRelativePath } from "@lando/landofile/bun-sh-discovery";
import type { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import type { HelpTokenResolution } from "./help-command-descriptor";
import type { TypeableName } from "./help-names";
import type { ToolingRebuildFailure } from "./tooling-cache-status";

/** The task a token names, if any task could hold it: a bare name, or `app:<name>`. */
export const toolingName = (token: string): string | undefined => {
  if (token.startsWith("-")) return undefined;
  if (token.startsWith("app:")) return token.slice("app:".length) || undefined;
  return token.includes(":") ? undefined : token;
};

export type ToolingAvailability =
  | Pick<ReadyCommandIndexEntry, "_tag" | "input" | "service" | "wrapper" | "runs" | "readsRouteFacts">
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

export type ToolingRoute =
  | { readonly _tag: "not-tooling" }
  | {
      readonly _tag: "built-in";
      readonly commandId: string;
      readonly entry: BuiltInCommandEntry;
      readonly resolution: HelpTokenResolution;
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
