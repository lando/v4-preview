import { closestKeys } from "@lando/sdk/schema";
import { commandTypoBudget } from "./command-typo-budget.ts";
import {
  type BuiltInCommandFacts,
  type CommandOwnerSource,
  type PluginCommandClaim,
  resolveCommandNamespace,
} from "./ownership.ts";

/** Every command an event step can name. `taskNames` are tooling tasks, without their `app:` prefix. */
export interface EventCommandClaims {
  readonly builtIns: BuiltInCommandFacts;
  readonly taskNames: ReadonlyArray<string>;
  readonly plugins: ReadonlyArray<PluginCommandClaim>;
}

/** The only spelling an event step's `command` accepts. */
export const canonicalCommandIdPattern = /^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)+$/u;

/** Who owns a canonical event-step target, by the precedence dispatch gives canonical ids. */
export const eventCommandOwner = (
  command: string,
  claims: EventCommandClaims,
): CommandOwnerSource | undefined => {
  if (!canonicalCommandIdPattern.test(command)) return undefined;
  const ownership = resolveCommandNamespace({
    builtIns: claims.builtIns,
    tooling: claims.taskNames.map((name) => ({ id: `app:${name}`, sourceKind: "tooling" })),
    // An event step names ids only, so plugin aliases claim nothing here.
    plugins: claims.plugins.map((plugin) => ({ ...plugin, aliases: [] })),
  }).lookup(command);
  return ownership.kind === "command" && ownership.spelling === "canonical"
    ? ownership.owner.source
    : undefined;
};

/** Ids the author probably meant: what the typed alias or task name runs, else the closest spellings. */
export const closestEventCommands = (command: string, claims: EventCommandClaims): readonly string[] => {
  const spellings: ReadonlyArray<readonly [spelling: string, id: string]> = [
    ...claims.builtIns.ids.map((id) => [id, id] as const),
    ...claims.builtIns.aliases,
    ...claims.plugins.flatMap(({ aliases, id }) =>
      [id, ...aliases].map((spelling) => [spelling, id] as const),
    ),
    ...claims.taskNames.flatMap((name) => [`app:${name}`, name].map((key) => [key, `app:${name}`] as const)),
  ];
  const idsFor = (spelling: string) => spellings.flatMap(([key, id]) => (key === spelling ? [id] : []));
  const meant = idsFor(command);
  const budget = commandTypoBudget(command);
  const ids =
    meant.length > 0 || budget === 0
      ? meant
      : closestKeys(command, [...new Set(spellings.map(([key]) => key))], budget).flatMap(idsFor);
  return [...new Set(ids)].filter((id) => eventCommandOwner(id, claims) !== undefined);
};
