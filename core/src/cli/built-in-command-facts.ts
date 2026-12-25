import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import {
  type BuiltInCommandFacts,
  type CommandNamespace,
  resolveCommandNamespace,
} from "@lando/engine/commands/ownership";
import { commandNamespaceHeads } from "@lando/engine/commands/reserved-tokens";
import { BUILT_IN_COMMAND_ALIASES, BUILT_IN_COMMAND_IDS } from "./built-in-command-meta";
import { COMMAND_TOPICS } from "./command-topics";

/** The built-in side of the command namespace, read from pure command metadata. */
export const BUILT_IN_COMMAND_FACTS: BuiltInCommandFacts = {
  ids: BUILT_IN_COMMAND_IDS,
  aliases: BUILT_IN_COMMAND_ALIASES,
  topics: Object.keys(COMMAND_TOPICS),
};

let builtInOnly: CommandNamespace | undefined;
// One resolution per policy object: help names every row of a render under the same policy.
const underPolicy = new WeakMap<CommandAliasPolicy, CommandNamespace>();

/** The built-in commands' namespace under an app's alias policy, with no tooling or plugin claims. */
export const builtInCommandNamespace = (policy?: CommandAliasPolicy): CommandNamespace => {
  if (policy === undefined) {
    builtInOnly ??= resolveCommandNamespace({ builtIns: BUILT_IN_COMMAND_FACTS });
    return builtInOnly;
  }
  const known = underPolicy.get(policy);
  if (known !== undefined) return known;
  const resolved = resolveCommandNamespace({ builtIns: BUILT_IN_COMMAND_FACTS, policy });
  underPolicy.set(policy, resolved);
  return resolved;
};

/** A plugin id cannot take a built-in id or alias, even if the app disables that alias. */
export const hasNoBuiltInCollision = ({ id }: { readonly id: string }): boolean =>
  builtInCommandNamespace().lookup(id).kind !== "command";

let heads: ReadonlySet<string> | undefined;

/** Whether `head` leads a built-in colon id or alias, such as `apps`, `share`, or `sources`. */
export const isBuiltInNamespaceHead = (head: string): boolean => {
  heads ??= commandNamespaceHeads(BUILT_IN_COMMAND_FACTS);
  return heads.has(head);
};
