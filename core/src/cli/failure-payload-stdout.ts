import { resolveBuiltInCommand } from "./built-in-command-registry";
import { commandDescriptorAliases } from "./command-catalog";
import { commandRequestsPayloadStdout } from "./command-stdout-request";
import { splitCommandTokens } from "./command-tokens";
import { flagDefinitionsForCommand } from "./compiled-argv";
import { specOwnerPolicy } from "./flag-claims";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";
import { type InvocationHead, possiblePayloadStdout } from "./invocation";

const staticCommandMetadata = (id: string) => {
  const builtIn = resolveBuiltInCommand(id)?.spec;
  if (builtIn !== undefined) return { spec: builtIn, flags: flagDefinitionsForCommand(builtIn) };
  const bundled =
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === id) ??
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => commandDescriptorAliases(row).includes(id));
  return bundled === undefined ? undefined : { spec: bundled, flags: bundled.flags };
};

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
