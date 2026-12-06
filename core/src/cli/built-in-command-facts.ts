import {
  type BuiltInCommandFacts,
  type CommandAliasPolicy,
  type CommandNamespace,
  commandNamespaceHeads,
  resolveCommandNamespace,
} from "@lando/engine/commands/ownership";
import { COMMAND_TOPICS } from "./command-topics";
import { BUILT_IN_COMMAND_ALIASES, BUILT_IN_COMMAND_IDS } from "./generated/command-ids";

/** The built-in side of the command namespace, read from the generated registry manifest. */
export const BUILT_IN_COMMAND_FACTS: BuiltInCommandFacts = {
  ids: BUILT_IN_COMMAND_IDS,
  aliases: BUILT_IN_COMMAND_ALIASES,
  topics: Object.keys(COMMAND_TOPICS),
};

let builtInOnly: CommandNamespace | undefined;

/** The built-in commands' namespace under an app's alias policy, with no tooling or plugin claims. */
export const builtInCommandNamespace = (policy?: CommandAliasPolicy): CommandNamespace => {
  if (policy !== undefined) return resolveCommandNamespace({ builtIns: BUILT_IN_COMMAND_FACTS, policy });
  builtInOnly ??= resolveCommandNamespace({ builtIns: BUILT_IN_COMMAND_FACTS });
  return builtInOnly;
};

let heads: ReadonlySet<string> | undefined;

/** Whether `head` leads a built-in colon id or alias, such as `apps`, `share`, or `sources`. */
export const isBuiltInNamespaceHead = (head: string): boolean => {
  heads ??= commandNamespaceHeads(BUILT_IN_COMMAND_FACTS);
  return heads.has(head);
};
