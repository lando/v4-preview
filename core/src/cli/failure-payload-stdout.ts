import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { resolveBuiltInCommand } from "./built-in-command-registry";
import { commandRequestsPayloadStdout } from "./command-stdout-request";
import { splitCommandTokens } from "./command-tokens";
import { flagDefinitionsForCommand } from "./compiled-argv";
import { specOwnerPolicy, specTailFor } from "./flag-claims";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";
import {
  type InvocationHead,
  possiblePayloadStdout,
  resolveInvocationHead,
  splitInvocation,
} from "./invocation";

const staticCommandMetadata = (id: string) => {
  const builtIn = resolveBuiltInCommand(id)?.spec;
  if (builtIn !== undefined) return { spec: builtIn, flags: flagDefinitionsForCommand(builtIn) };
  const bundled =
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === id) ??
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => commandDescriptorAliases(row).includes(id));
  return bundled === undefined ? undefined : { spec: bundled, flags: bundled.flags };
};

/** Bound diagnostic reads for a known command tail before routing has an owner. */
export const staticCommandTailSplit = (
  argv: ReadonlyArray<string>,
  head: InvocationHead = resolveInvocationHead(argv),
) => {
  if (head.commandId === undefined) return undefined;
  const metadata = staticCommandMetadata(head.commandId);
  if (metadata === undefined || specTailFor(metadata.spec) !== "command") return undefined;
  return splitInvocation(argv, head, specOwnerPolicy(metadata.spec, metadata.flags));
};

export const staticCommandTailGlobals = (argv: ReadonlyArray<string>, head?: InvocationHead) =>
  staticCommandTailSplit(argv, head)?.globals ?? argv;

/** Static identity is a hint for failure routing, not another pass of command resolution. */
export const failurePayloadStdout = (argv: ReadonlyArray<string>, head: InvocationHead): boolean => {
  if (head.commandId === undefined) return false;
  const metadata = staticCommandMetadata(head.commandId);
  if (metadata === undefined) return possiblePayloadStdout(argv, head);
  const { spec, flags } = metadata;
  return commandRequestsPayloadStdout(
    spec,
    splitCommandTokens(argv.slice(head.commandEndIndex + 1), specOwnerPolicy(spec, flags)).command,
    flags,
  );
};
