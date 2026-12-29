import type { CommandAliasPolicy } from "./alias-policy.ts";
import {
  RESERVED_PREFIXES,
  commandNamespaceHeads,
  dispatcherReason,
  fixedAliasOwner,
  reservedToolingNameOwner,
} from "./reserved-tokens.ts";

/**
 * Who answers a typed command token. Every surface that names, routes, lists, or lints a command
 * asks this one resolver, so they cannot disagree. Pure, with no package imports: cold paths use it.
 *
 * Precedence: canonical ids first (built-in, then tooling `app:<name>`, then plugin); then aliases
 * (built-in top-level aliases and `commandAliases.custom` bindings, then tooling bare names, then
 * plugin aliases). `help`, flag spellings, and namespace heads are the dispatcher's and never route
 * to a command they do not name.
 */

export interface BuiltInCommandFacts {
  readonly ids: ReadonlyArray<string>;
  /** Each built-in top-level alias with the canonical id it runs, flag spellings included. */
  readonly aliases: ReadonlyArray<readonly [alias: string, commandId: string]>;
  /** Core help topics, such as `recipes` or `meta:plugin`. */
  readonly topics: ReadonlyArray<string>;
}

export interface ToolingCommandClaim {
  readonly id: string;
  readonly sourceKind: "tooling" | "bun-script";
}

export interface PluginCommandClaim {
  readonly id: string;
  readonly pluginName: string;
  /** Discovery tier the contribution came from. */
  readonly provenance: string;
  readonly aliases: ReadonlyArray<string>;
}

export interface CommandNamespaceInput {
  readonly builtIns: BuiltInCommandFacts;
  readonly tooling?: ReadonlyArray<ToolingCommandClaim>;
  readonly plugins?: ReadonlyArray<PluginCommandClaim>;
  readonly policy?: CommandAliasPolicy | undefined;
}

export type CommandOwnerSource = "built-in" | "tooling" | "plugin";

export type CommandOwner =
  | { readonly source: "built-in"; readonly id: string }
  | ({ readonly source: "tooling" } & ToolingCommandClaim)
  | ({ readonly source: "plugin" } & Omit<PluginCommandClaim, "aliases">);

/**
 * How a command holds a token: its id, a declared alias, a built-in's flag spelling (such as `-v`),
 * a reserved built-in name (`run`, `scratch`, `scratch:*`, `global:*`, `init`, `create`), a fixed alias (`start`
 * for `app:start`), a `custom` binding, or a task's own name. No alias policy touches a flag spelling,
 * a reserved name, or a fixed alias.
 */
export type SpellingKind = "canonical" | "alias" | "flag" | "reserved" | "fixed" | "custom" | "name";

export interface Spelling {
  readonly token: string;
  readonly kind: SpellingKind;
}

/** Why the dispatcher keeps a token no command owns. */
export type ReservedTokenKind = "help" | "flag" | "namespace" | "reserved-name";

export type TokenOwnership =
  | { readonly kind: "command"; readonly owner: CommandOwner; readonly spelling: SpellingKind }
  | { readonly kind: "reserved"; readonly reason: ReservedTokenKind }
  | { readonly kind: "alias-disabled" }
  | { readonly kind: "unowned" };

export interface ResolvedCommand {
  readonly owner: CommandOwner;
  /** Tokens that reach this command, canonical id first, then aliases in claim order. */
  readonly spellings: ReadonlyArray<Spelling>;
  /** The command that holds this command's canonical id instead; such a command has no spelling. */
  readonly shadowedBy?: CommandOwner;
}

export interface PluginAliasConflict {
  readonly token: string;
  readonly loser: Omit<PluginCommandClaim, "aliases">;
  /** The owner of the token, or undefined when Lando reserves it. */
  readonly winner: CommandOwner | undefined;
}

export interface CommandNamespace {
  readonly commands: ReadonlyArray<ResolvedCommand>;
  readonly lookup: (token: string) => TokenOwnership;
  /** The claim a source made for `id`, whether or not it won the id. */
  readonly command: (source: CommandOwnerSource, id: string) => ResolvedCommand | undefined;
  readonly conflicts: ReadonlyArray<PluginAliasConflict>;
}

/**
 * Whether `policy` disables `token` itself: aliases are on, `excludes` lists it, and no `custom` binding
 * names it, since a binding wins over `excludes`. Under `enabled: false` the `excludes` list is moot.
 */
export const aliasDisabledByPolicy = (policy: CommandAliasPolicy | undefined, token: string): boolean =>
  policy?.enabled !== false &&
  (policy?.excludes ?? []).includes(token) &&
  !Object.hasOwn(policy?.custom ?? {}, token);

export const resolveCommandNamespace = (input: CommandNamespaceInput): CommandNamespace => {
  const { builtIns, policy } = input;
  const policyActive = policy?.enabled !== false;
  const custom = policyActive ? (policy?.custom ?? {}) : {};
  const excluded = new Set(policyActive ? (policy?.excludes ?? []) : []);
  const globalCustom = new Set(policy?.globalCustom ?? []);
  const topics = new Set(builtIns.topics);
  const builtInAliasTokens = new Set(builtIns.aliases.map(([alias]) => alias));
  const pluginAliasTokens = new Set((input.plugins ?? []).flatMap((plugin) => plugin.aliases));
  const builtInIds = new Set(builtIns.ids);
  // A head that is itself a built-in token (`recipes`, `share`) routes like any other token.
  const heads = new Set(
    [...commandNamespaceHeads(builtIns)].filter(
      (head) => !builtInAliasTokens.has(head) && !builtInIds.has(head),
    ),
  );
  const reservedColonToken = (token: string) =>
    token.includes(":") &&
    (topics.has(token) || RESERVED_PREFIXES.some((prefix) => token.startsWith(prefix)));
  const reservedKind = (token: string): ReservedTokenKind | undefined => {
    const dispatcher = dispatcherReason(token);
    if (dispatcher !== undefined) return dispatcher;
    if (reservedToolingNameOwner(token) !== undefined) return "reserved-name";
    return heads.has(token) || topics.has(token) || reservedColonToken(token) ? "namespace" : undefined;
  };
  /** A task's own name routes unless the dispatcher keeps it or it spells another task's id. */
  const nameRoutable = (name: string) =>
    !name.startsWith("app:") &&
    dispatcherReason(name) === undefined &&
    reservedToolingNameOwner(name) === undefined &&
    !heads.has(name) &&
    !reservedColonToken(name);
  const boundElsewhere = (token: string, id: string) => Object.hasOwn(custom, token) && custom[token] !== id;

  const owners = new Map<string, { readonly owner: CommandOwner; readonly spelling: SpellingKind }>();
  const commands = new Map<
    string,
    { owner: CommandOwner; spellings: Spelling[]; shadowedBy?: CommandOwner }
  >();
  const keyOf = (source: CommandOwnerSource, id: string) => `${source} ${id}`;
  const conflicts: PluginAliasConflict[] = [];
  const claim = (owner: CommandOwner, token: string, kind: SpellingKind): boolean => {
    if (owners.has(token)) return false;
    owners.set(token, { owner, spelling: kind });
    commands.get(keyOf(owner.source, owner.id))?.spellings.push({ token, kind });
    return true;
  };
  const register = (owner: CommandOwner) => {
    if (commands.has(keyOf(owner.source, owner.id))) return;
    // A reserved built-in name is Lando's even before a built-in answers it: a plugin id never takes it.
    if (owner.source === "plugin" && reservedToolingNameOwner(owner.id) !== undefined) {
      const { source: _source, ...loser } = owner;
      commands.set(keyOf(owner.source, owner.id), { owner, spellings: [] });
      conflicts.push({ token: owner.id, loser, winner: undefined });
      return;
    }
    // A plugin id that spells a built-in alias never routes, whatever the alias policy says.
    const aliasOwner =
      owner.source === "plugin" ? builtIns.aliases.find(([alias]) => alias === owner.id)?.[1] : undefined;
    const winner: CommandOwner | undefined =
      owners.get(owner.id)?.owner ??
      (aliasOwner === undefined ? undefined : { source: "built-in", id: aliasOwner });
    commands.set(keyOf(owner.source, owner.id), {
      owner,
      spellings: [],
      ...(winner === undefined ? {} : { shadowedBy: winner }),
    });
    if (winner === undefined) claim(owner, owner.id, "canonical");
  };
  const reaches = (owner: CommandOwner) =>
    commands.get(keyOf(owner.source, owner.id))?.spellings[0]?.kind === "canonical";

  for (const id of builtIns.ids) register({ source: "built-in", id });
  for (const tooling of input.tooling ?? []) register({ source: "tooling", ...tooling });
  for (const { aliases: _aliases, ...plugin } of input.plugins ?? [])
    register({ source: "plugin", ...plugin });

  // A reserved built-in name or a fixed alias is claimed like an id: no binding remaps it.
  const policyFixed = (token: string) =>
    dispatcherReason(token) !== undefined ||
    reservedToolingNameOwner(token) !== undefined ||
    fixedAliasOwner(builtIns, token) !== undefined;
  const customBindings = Object.entries(custom)
    .filter(([token]) => !policyFixed(token))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const claimCustoms = (owner: CommandOwner) => {
    for (const [token, target] of customBindings)
      if (target === owner.id && (owner.source !== "tooling" || !globalCustom.has(token)))
        claim(owner, token, "custom");
  };
  const aliasAllowed = (token: string, id: string) =>
    policyActive && !excluded.has(token) && !boundElsewhere(token, id);

  const builtInAliases = new Map<string, string[]>();
  for (const [alias, id] of builtIns.aliases)
    builtInAliases.set(id, [...(builtInAliases.get(id) ?? []), alias]);
  for (const id of builtIns.ids) {
    const owner: CommandOwner = { source: "built-in", id };
    const aliases = builtInAliases.get(id) ?? [];
    // Names no policy moves come first, so help leads with them over a `custom` binding.
    for (const alias of aliases)
      if (dispatcherReason(alias) === "flag") claim(owner, alias, "flag");
      else if (reservedToolingNameOwner(alias) !== undefined) claim(owner, alias, "reserved");
      else if (fixedAliasOwner(builtIns, alias) !== undefined) claim(owner, alias, "fixed");
    claimCustoms(owner);
    for (const alias of aliases)
      if (!policyFixed(alias) && aliasAllowed(alias, id)) claim(owner, alias, "alias");
  }
  for (const tooling of input.tooling ?? []) {
    const owner: CommandOwner = { source: "tooling", ...tooling };
    if (!reaches(owner)) continue;
    claimCustoms(owner);
    const name = tooling.id.slice("app:".length);
    const nested = tooling.sourceKind === "bun-script" && name.includes(":");
    // `enabled: false` removes aliases; a task's own name is not one, but `excludes` and `custom` still apply.
    if (!nested && nameRoutable(name) && !excluded.has(name) && !boundElsewhere(name, tooling.id))
      claim(owner, name, "name");
  }
  for (const plugin of input.plugins ?? []) {
    const { aliases, ...identity } = plugin;
    const owner: CommandOwner = { source: "plugin", ...identity };
    if (!reaches(owner)) continue;
    claimCustoms(owner);
    for (const alias of aliases) {
      if (!aliasAllowed(alias, plugin.id)) continue;
      const winner = owners.get(alias)?.owner;
      if (winner !== undefined && winner.id === plugin.id) continue;
      if (winner !== undefined || reservedKind(alias) !== undefined) {
        conflicts.push({ token: alias, loser: identity, winner });
        continue;
      }
      claim(owner, alias, "alias");
    }
  }

  const lookup = (token: string): TokenOwnership => {
    const owned = owners.get(token);
    if (owned !== undefined) return { kind: "command", ...owned };
    const dispatcher = dispatcherReason(token);
    if (dispatcher !== undefined) return { kind: "reserved", reason: dispatcher };
    if (heads.has(token)) return { kind: "reserved", reason: "namespace" };
    // No alias setting touches a reserved name, so switching aliases off never makes it a disabled alias.
    if (reservedToolingNameOwner(token) !== undefined) return { kind: "reserved", reason: "reserved-name" };
    if (
      aliasDisabledByPolicy(policy, token) ||
      (!policyActive &&
        (builtInAliasTokens.has(token) ||
          pluginAliasTokens.has(token) ||
          Object.hasOwn(policy?.custom ?? {}, token)))
    )
      return { kind: "alias-disabled" };
    const reserved = reservedKind(token);
    return reserved === undefined ? { kind: "unowned" } : { kind: "reserved", reason: reserved };
  };
  return {
    commands: [...commands.values()],
    lookup,
    command: (source, id) => commands.get(keyOf(source, id)),
    conflicts,
  };
};
