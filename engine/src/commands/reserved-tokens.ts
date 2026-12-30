import type { BuiltInCommandFacts } from "./ownership.ts";

const RESERVED_TOOLING_NAMES: ReadonlyMap<string, string> = new Map([
  ["run", "apps:scratch:run"],
  ["scratch", "apps:scratch:start"],
  ["init", "apps:init"],
  ["create", "apps:create"],
  ["workspace", "apps:workspace:create"],
]);
export const RESERVED_PREFIXES = [
  "scratch:",
  "global:",
  "meta:plugin:",
  "meta:global:",
  "plugin:",
  "workspace:",
] as const;

/** The built-in a reserved tooling name belongs to; no `commandAliases` setting frees one. */
export const reservedToolingNameOwner = (name: string): string | undefined =>
  RESERVED_TOOLING_NAMES.get(name) ??
  (name.startsWith("scratch:") || name.startsWith("workspace:")
    ? `apps:${name}`
    : name.startsWith("global:")
      ? `meta:${name}`
      : undefined);

// Fixed aliases per alias list, derived once: resolution asks about every alias, and help resolves often.
const fixedAliasSets = new WeakMap<BuiltInCommandFacts["aliases"], ReadonlySet<string>>();

const fixedAliases = (aliases: BuiltInCommandFacts["aliases"]): ReadonlySet<string> => {
  const known = fixedAliasSets.get(aliases);
  if (known !== undefined) return known;
  const derived = new Set(aliases.flatMap(([alias, id]) => (id === `app:${alias}` ? [alias] : [])));
  fixedAliasSets.set(aliases, derived);
  return derived;
};

/**
 * The built-in a fixed alias always runs: a built-in top-level alias `<name>` whose canonical id is
 * `app:<name>`, such as `start` or `share:list`. No `commandAliases` setting disables or remaps one; a
 * task named `<name>` could never take it anyway, because the built-in owns `app:<name>`.
 */
export const fixedAliasOwner = (
  builtIns: Pick<BuiltInCommandFacts, "aliases">,
  token: string,
): string | undefined => (fixedAliases(builtIns.aliases).has(token) ? `app:${token}` : undefined);

/** Heads of the built-in colon ids and aliases, such as `apps`, `global`, or `sources`. */
export const commandNamespaceHeads = (builtIns: BuiltInCommandFacts): ReadonlySet<string> =>
  new Set(
    [...builtIns.ids, ...builtIns.aliases.map(([alias]) => alias)].flatMap((token) => {
      const separator = token.indexOf(":");
      return separator > 0 ? [token.slice(0, separator)] : [];
    }),
  );

/** Tokens the dispatcher reads itself: `help` and every flag spelling. */
export const dispatcherReason = (token: string): "help" | "flag" | undefined =>
  token === "help" ? "help" : token.startsWith("-") ? "flag" : undefined;
