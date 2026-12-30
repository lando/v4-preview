import type { AppCommandIndexPayload, CommandIndexEntry } from "@lando/engine/cache/command-index";
import { type CommandAliasPolicy, mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import {
  type CommandNamespace,
  type CommandOwner,
  type ResolvedCommand,
  resolveCommandNamespace,
} from "@lando/engine/commands/ownership";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { CATALOG_DIAGNOSTIC_LIMIT, type ManifestDiagnostic } from "@lando/engine/plugins/manifest-selection";
import { BUILT_IN_COMMAND_FACTS } from "./built-in-command-facts";
import {
  BUILT_IN_COMMAND_META_BY_ID,
  type BuiltInCommandMeta,
  type BuiltInUnavailablePlan,
} from "./built-in-command-meta";
import { commandNames } from "./cold-help";
import { destructivePolicyOf } from "./destructive-policy";
import type { PluginCommandRow } from "./plugin-command-catalog";
import { type ToolingAvailability, toolingAvailability } from "./tooling-availability";
import type { CliAppCommandCacheReadResult } from "./tooling-cache-status";

interface CommandCatalogIdentity {
  readonly id: string;
  readonly summary: string;
  readonly hidden: boolean;
  readonly tokens: readonly string[];
  readonly primary: string;
  readonly extras: readonly string[];
  readonly plugin?: PluginCommandRow;
  readonly mcpAllowed?: boolean;
  readonly destructive?: true;
  readonly unavailable?: BuiltInUnavailablePlan;
}
export type CommandCatalogEntry = CommandCatalogIdentity &
  (
    | { readonly source: "built-in" | "plugin" }
    | { readonly source: "tooling"; readonly availability: ToolingAvailability }
  );
/** A tooling task no spelling reaches, because another command holds its canonical id. */
export interface ShadowedCatalogEntry {
  readonly id: string;
  readonly summary: string;
  readonly hidden: boolean;
  readonly availability: ToolingAvailability;
  readonly shadowedBy: CommandOwner;
}
export interface CommandCatalog {
  readonly entries: readonly CommandCatalogEntry[];
  readonly shadowed: readonly ShadowedCatalogEntry[];
  readonly byToken: ReadonlyMap<string, CommandCatalogEntry>;
  readonly diagnostics: readonly ManifestDiagnostic[];
  readonly resolve: (token: string) => CommandCatalogEntry | undefined;
  readonly namespace: CommandNamespace;
}
export const commandDescriptorNotice = (
  descriptor: Pick<BuiltInCommandMeta, "id" | "aliases" | "topLevelAlias" | "deprecated">,
  token: string,
) => {
  if (token === descriptor.id) return descriptor.deprecated;
  const top = descriptor.topLevelAlias;
  const aliases = [
    ...(descriptor.aliases ?? []),
    ...(top === true || top === false || top === undefined ? [] : Array.isArray(top) ? top : [top]),
  ];
  const alias = aliases.find((entry) => typeof entry !== "string" && entry.name === token);
  return typeof alias === "object" ? alias.deprecated : undefined;
};
const builtIns = BUILT_IN_COMMAND_META_BY_ID;

/**
 * An app's indexed commands with the effective alias policy: the index holds only the app's own
 * policy, so every reader layers it over the invocation's global policy here, never by hand.
 */
export interface CommandView {
  readonly entries: ReadonlyArray<CommandIndexEntry>;
  /** The app's own policy and the global one, kept apart because only app findings refuse every route. */
  readonly app: CommandAliasPolicy | undefined;
  readonly global: CommandAliasPolicy | undefined;
  /** `app` layered over `global`. */
  readonly policy: CommandAliasPolicy | undefined;
}

export const commandView = (
  cache: Pick<AppCommandIndexPayload, "entries" | "aliasPolicy"> | null | undefined,
  globalPolicy: CommandAliasPolicy | undefined,
): CommandView => ({
  entries: cache?.entries ?? [],
  app: cache?.aliasPolicy,
  global: globalPolicy,
  policy: mergeCommandAliasPolicies(globalPolicy, cache?.aliasPolicy),
});

/**
 * The app policy routing applies for an index read: a fresh index's, else the one a stale index
 * recorded (kept when its rebuild fails). Routing, targeted help, root help, and the plugin catalog
 * all take it from here, so none of them can follow a different app layer than dispatch does.
 */
export const indexedAppAliasPolicy = (
  receipt: CliAppCommandCacheReadResult | null | undefined,
): AppCommandIndexPayload["aliasPolicy"] => {
  if (receipt === null || receipt === undefined) return undefined;
  switch (receipt.status) {
    case "fresh":
      return receipt.payload.aliasPolicy;
    case "stale":
    case "rebuild-failed":
      return receipt.aliasPolicy;
    case "missing":
    case "invalid":
      return undefined;
    default:
      return receipt satisfies never;
  }
};

/** The view routing uses for an index read: a fresh index's tasks, and the app policy it routes by. */
export const indexCommandView = (
  receipt: CliAppCommandCacheReadResult | null | undefined,
  globalPolicy: CommandAliasPolicy | undefined,
): CommandView => {
  if (receipt?.status === "fresh") return commandView(receipt.payload, globalPolicy);
  const app = indexedAppAliasPolicy(receipt);
  return commandView({ entries: [], ...(app === undefined ? {} : { aliasPolicy: app }) }, globalPolicy);
};

/** Summaries, availability, and help names projected onto the one command namespace. */
export const buildCommandCatalog = (
  plugins: readonly PluginCommandRow[] = [],
  view?: CommandView | null,
): CommandCatalog => {
  const tooling = new Map((view?.entries ?? []).map((entry) => [entry.id, entry]));
  const pluginRows = new Map(plugins.map((row) => [row.id, row]));
  const namespace = resolveCommandNamespace({
    builtIns: BUILT_IN_COMMAND_FACTS,
    tooling: [...tooling.values()].map((entry) => ({ id: entry.id, sourceKind: entry.sourceKind })),
    plugins: plugins.map((row) => ({
      id: row.id,
      pluginName: row.pluginName,
      provenance: row.source,
      aliases: commandDescriptorAliases(row.descriptor),
    })),
    policy: view?.policy,
  });
  const project = (command: ResolvedCommand): CommandCatalogEntry | undefined => {
    const { owner, spellings } = command;
    const names = commandNames(owner.id, spellings, { taskName: false });
    const identity = {
      id: owner.id,
      tokens: spellings.map((spelling) => spelling.token),
      primary: names.primary,
      extras: names.extras,
    };
    switch (owner.source) {
      case "built-in": {
        const entry = builtIns[owner.id];
        if (entry === undefined) return undefined;
        return {
          ...identity,
          summary: entry.summary,
          source: "built-in",
          hidden: entry.hidden === true,
          ...(entry.mcpAllowed === undefined ? {} : { mcpAllowed: entry.mcpAllowed }),
          ...(entry.destructive === undefined ? {} : { destructive: true }),
          ...(entry.unavailable === undefined ? {} : { unavailable: entry.unavailable }),
        };
      }
      case "tooling": {
        const entry = tooling.get(owner.id);
        if (entry === undefined) return undefined;
        return {
          ...identity,
          summary: entry.summary,
          source: "tooling",
          availability: toolingAvailability(entry),
          hidden: entry.visibility === "internal",
          ...(entry.destructive === undefined ? {} : { destructive: true }),
        };
      }
      case "plugin": {
        const row = pluginRows.get(owner.id);
        if (row === undefined) return undefined;
        return {
          ...identity,
          summary: row.summary,
          source: "plugin",
          hidden: row.descriptor.hidden === true,
          plugin: row,
          ...(destructivePolicyOf(row.descriptor.destructive) === undefined ? {} : { destructive: true }),
          ...(row.descriptor.mcpAllowed === undefined ? {} : { mcpAllowed: row.descriptor.mcpAllowed }),
        };
      }
      default:
        return owner satisfies never;
    }
  };
  const entries = namespace.commands.flatMap((command) => {
    if (command.spellings.length === 0) return [];
    const entry = project(command);
    return entry === undefined ? [] : [entry];
  });
  const shadowed = namespace.commands.flatMap((command): ShadowedCatalogEntry[] => {
    if (command.shadowedBy === undefined || command.owner.source !== "tooling") return [];
    const entry = tooling.get(command.owner.id);
    if (entry === undefined) return [];
    return [
      {
        id: entry.id,
        summary: entry.summary,
        hidden: entry.visibility === "internal",
        availability: toolingAvailability(entry),
        shadowedBy: command.shadowedBy,
      },
    ];
  });
  const winnerOf = (
    owner: CommandOwner | undefined,
  ): {
    readonly source: PluginCommandRow["source"] | "built-in" | "tooling" | "core";
    readonly pluginName?: string;
    readonly commandId?: string;
  } => {
    if (owner === undefined) return { source: "core" };
    switch (owner.source) {
      case "built-in":
      case "tooling":
        return { source: owner.source, commandId: owner.id };
      case "plugin": {
        const row = pluginRows.get(owner.id);
        return row === undefined
          ? { source: "core" }
          : { source: row.source, pluginName: row.pluginName, commandId: owner.id };
      }
      default:
        return owner satisfies never;
    }
  };
  const byToken = new Map<string, CommandCatalogEntry>();
  for (const entry of entries) for (const token of entry.tokens) byToken.set(token, entry);
  const conflicts = namespace.conflicts.slice(0, CATALOG_DIAGNOSTIC_LIMIT);
  const diagnostics = conflicts.flatMap((conflict): ManifestDiagnostic[] => {
    const loser = pluginRows.get(conflict.loser.id);
    if (loser === undefined) return [];
    return [
      {
        _tag: "CommandAliasConflictError",
        ...(conflict.token === conflict.loser.id
          ? {
              message: `Command ${conflict.token} (${conflict.loser.pluginName}) is ignored because Lando reserves its name.`,
              remediation: "Give the plugin command an id in the plugin's own namespace.",
            }
          : {
              message: `Alias ${conflict.token} for ${conflict.loser.id} (${conflict.loser.pluginName}) is ignored because ${
                conflict.winner === undefined ? "Lando reserves it" : `${conflict.winner.id} owns it`
              }.`,
              remediation: `Run \`lando ${conflict.loser.id}\`, or give the plugin command a different alias.`,
            }),
        winner: winnerOf(conflict.winner),
        loser: { pluginName: loser.pluginName, source: loser.source, commandId: loser.id },
      },
    ];
  });
  return { entries, shadowed, byToken, diagnostics, resolve: (token) => byToken.get(token), namespace };
};
