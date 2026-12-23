/**
 * MCP catalog generation.
 *
 * The catalog is the `lando mcp --list` shape: every tool the effective
 * allowlist exposes, projected from the canonical command registry. The
 * effective set is the generated default allowlist plus `allow`/`--allow`,
 * minus `deny`/`--deny` (deny wins over allow).
 */
import {
  type BuiltInCommandFacts,
  type CommandOwnerSource,
  resolveCommandNamespace,
} from "@lando/engine/commands/ownership";
import type { McpCatalog, McpCatalogOptions, McpToolDescriptor } from "@lando/sdk/schema";

import { filterMcpDefaultAllowlist, isMcpDestructiveCommand, isMcpNeverAllowed } from "./allowlist";
import type { McpCommandSpec } from "./registry";
import { type McpCommandEntry, deriveToolInputSchema } from "./registry";

export interface EffectiveAllowlistInput {
  readonly defaults: ReadonlyArray<string>;
  readonly allow?: ReadonlyArray<string> | undefined;
  readonly deny?: ReadonlyArray<string> | undefined;
}

export interface EffectiveAllowlist {
  readonly ids: ReadonlySet<string>;
  /** Human-readable provenance for the effective set (defaults + config/flags). */
  readonly source: string;
}

/**
 * Compute the effective tool allowlist: defaults ∪ allow, minus deny. Deny wins
 * over allow, so an id in both is excluded; never-allowed ids are always excluded.
 */
export const computeEffectiveAllowlist = (input: EffectiveAllowlistInput): EffectiveAllowlist => {
  const deny = new Set(input.deny ?? []);
  const ids = new Set<string>();
  for (const id of [...input.defaults, ...(input.allow ?? [])])
    if (!deny.has(id) && !isMcpNeverAllowed(id)) ids.add(id);
  const parts = ["defaults"];
  if ((input.allow ?? []).length > 0) parts.push("allow");
  if (deny.size > 0) parts.push("deny");
  return { ids, source: parts.join("+") };
};

/**
 * Session allow policy. `defaults` is the reviewed default allowlist before any owner is known;
 * `allow` and `deny` come from global config and CLI options, never from an app's files.
 */
export interface McpAllowPolicy {
  readonly defaults: ReadonlySet<string>;
  readonly allow: ReadonlySet<string>;
  readonly deny: ReadonlySet<string>;
}

export const makeMcpAllowPolicy = (input: EffectiveAllowlistInput): McpAllowPolicy => ({
  defaults: new Set(input.defaults),
  allow: new Set(input.allow ?? []),
  deny: new Set(input.deny ?? []),
});

/** Whether some owner of `id` could be authorized: deny wins and never-allowed ids stay excluded. */
export const isMcpIdAuthorizable = (policy: McpAllowPolicy, id: string): boolean =>
  !policy.deny.has(id) && !isMcpNeverAllowed(id) && (policy.allow.has(id) || policy.defaults.has(id));

/**
 * Authorize the selected owner of a tool. An explicit allowance covers any owner; a default
 * allowance covers only built-ins and reviewed bundled contributions, so an external plugin that
 * replaces a default-allowed bundled id does not inherit it.
 */
export const isMcpToolingAuthorized = (policy: McpAllowPolicy, id: string): boolean =>
  !policy.deny.has(id) && !isMcpNeverAllowed(id);

export type McpCommandOwner = Pick<McpCommandEntry, "plugin"> & {
  readonly spec: Pick<McpCommandSpec, "id" | "mcpAllowed" | "destructive"> & {
    readonly hidden?: boolean;
  };
} & ({ readonly kind: "command" } | { readonly kind: "tooling" });

export const isMcpEntryAuthorized = (policy: McpAllowPolicy, entry: McpCommandOwner): boolean => {
  if (entry.spec.hidden === true) return false;
  switch (entry.kind) {
    case "tooling":
      return isMcpToolingAuthorized(policy, entry.spec.id);
    case "command":
      return (
        isMcpIdAuthorizable(policy, entry.spec.id) &&
        (policy.allow.has(entry.spec.id) || filterMcpDefaultAllowlist([entry.spec.id], [entry]).length === 1)
      );
    default:
      return entry satisfies never;
  }
};

export const toDescriptor = (spec: McpCommandSpec): McpToolDescriptor => ({
  toolId: spec.id,
  commandId: spec.id,
  title: spec.summary,
  description: spec.description ?? spec.summary,
  destructive: isMcpDestructiveCommand(spec),
  inputSchema: deriveToolInputSchema(spec),
});

/**
 * What decides who holds a tool id besides the entries themselves. `builtInCommands` are the host
 * dispatcher's built-in ids and aliases: a plugin id that spells either never routes to the plugin.
 * `toolingClaims` lists every task the app's index holds, including internal and disabled ones that
 * are never tools but still keep their ids from a plugin.
 */
export interface McpOwnershipFacts {
  readonly builtInCommands: BuiltInCommandFacts;
  readonly toolingClaims?: ReadonlyArray<string> | undefined;
}

/**
 * One owner per tool id, by the precedence dispatch gives canonical ids: a built-in command, then a
 * tooling task, then a plugin command. Built-in entries add their ids to the built-in facts, so an
 * MCP-only view such as `app:config:get` keeps its id like any built-in.
 */
export const selectMcpOwners = <
  A extends {
    readonly kind: "command" | "tooling";
    readonly spec: { readonly id: string };
    readonly plugin?: unknown;
  },
>(
  entries: readonly (A | undefined)[],
  facts: McpOwnershipFacts,
): readonly A[] => {
  const present = entries.filter((entry): entry is A => entry !== undefined);
  const sourceOf = (entry: A): CommandOwnerSource =>
    entry.kind === "tooling" ? "tooling" : entry.plugin === undefined ? "built-in" : "plugin";
  const ids = (source: CommandOwnerSource) =>
    present.filter((entry) => sourceOf(entry) === source).map((entry) => entry.spec.id);
  const namespace = resolveCommandNamespace({
    builtIns: { ...facts.builtInCommands, ids: [...facts.builtInCommands.ids, ...ids("built-in")] },
    tooling: [...new Set([...ids("tooling"), ...(facts.toolingClaims ?? [])])].map((id) => ({
      id,
      sourceKind: "tooling" as const,
    })),
    plugins: ids("plugin").map((id) => ({ id, pluginName: "", provenance: "", aliases: [] })),
  });
  const owners = new Map<string, A>();
  for (const entry of present) {
    const ownership = namespace.lookup(entry.spec.id);
    if (
      !owners.has(entry.spec.id) &&
      ownership.kind === "command" &&
      ownership.owner.source === sourceOf(entry)
    )
      owners.set(entry.spec.id, entry);
  }
  return [...owners.values()];
};

export interface BuildCatalogInput {
  /** Command entries projected as tools (filtered by the effective allowlist). */
  readonly commandEntries: ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "command" }>>;
  /** Tooling-task entries projected as tools only when `options.tooling` is true. */
  readonly toolingEntries?: ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "tooling" }>> | undefined;
  readonly effective: EffectiveAllowlist;
  readonly options?: McpCatalogOptions | undefined;
  /** The host dispatcher's built-in ids and aliases. */
  readonly builtInCommands: BuiltInCommandFacts;
}

/**
 * Build the MCP catalog. Command tools are the effective-allowlist members;
 * tooling tools are appended when `options.tooling` is effective. Tools are
 * sorted by canonical id.
 */
export const buildCatalog = (input: BuildCatalogInput): McpCatalog => {
  const tools: McpToolDescriptor[] = [];
  const entries = selectMcpOwners(
    [...input.commandEntries, ...(input.options?.tooling === true ? (input.toolingEntries ?? []) : [])],
    { builtInCommands: input.builtInCommands },
  );
  for (const entry of entries) {
    if (input.effective.ids.has(entry.spec.id)) tools.push(toDescriptor(entry.spec));
  }
  tools.sort((left, right) => left.toolId.localeCompare(right.toolId));
  return { tools };
};
