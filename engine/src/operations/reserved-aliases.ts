import { CommandAliasConflictError } from "@lando/sdk/errors";
import { reservedToolingNameOwner } from "../commands/reserved-tokens.ts";

export const commandAliasConflictError = (
  alias: string,
  claimedBy: string,
  builtInOwner?: string,
): CommandAliasConflictError => {
  const reservedFor = builtInOwner ?? reservedToolingNameOwner(alias) ?? alias;
  return new CommandAliasConflictError({
    message: `Top-level alias ${alias} is reserved for the built-in ${reservedFor} command and cannot be claimed by ${claimedBy}.`,
    alias,
    claimedBy,
    reservedFor,
    remediation: `Rename ${claimedBy}. ${alias} is reserved for the built-in ${reservedFor} command, and no commandAliases setting frees it.`,
  });
};

export const assertTopLevelAliasesClaimable = (commandId: string, aliases: ReadonlyArray<string>): void => {
  for (const alias of aliases) {
    const owner = reservedToolingNameOwner(alias);
    if (owner !== undefined && owner !== commandId) {
      throw commandAliasConflictError(alias, `command ${commandId}`);
    }
  }
};

export const reservedToolingNameConflict = (
  name: string,
  serviceTypeId?: string,
): CommandAliasConflictError | undefined => {
  const owner = reservedToolingNameOwner(name);
  if (owner === undefined) return undefined;
  const claimedBy =
    serviceTypeId === undefined ? `tooling task ${name}` : `service type ${serviceTypeId} task ${name}`;
  return new CommandAliasConflictError({
    message: `${claimedBy.charAt(0).toUpperCase()}${claimedBy.slice(1)} can't use the name ${name}, which belongs to the built-in ${owner} command.`,
    alias: name,
    claimedBy,
    reservedFor: owner,
    remediation:
      serviceTypeId === undefined
        ? `Rename tooling task ${name}; ${name} belongs to ${owner}.`
        : `Set tooling.${name}: false in the Landofile to drop service type ${serviceTypeId}'s task, or redefine it under another name.`,
  });
};
