import type { AppCommandIndexPayload, CommandIndexEntry } from "@lando/engine/cache/command-index";
import { aliasRegistrationError, aliasRegistrationFindings } from "@lando/engine/commands/alias-registration";
import type { CommandAliasPolicy } from "@lando/engine/commands/ownership";
import type { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import { BUILT_IN_COMMAND_FACTS } from "./built-in-command-facts";
import { escapeDiagnosticText } from "./diagnostic-text";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";

const BUNDLED_PLUGIN_IDS = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.id);

/** The first reason an app's command index can't register, as the tagged error a rebuild reports. */
export const commandAliasRegistrationError = (
  policy: CommandAliasPolicy | undefined,
  appCommandIds: ReadonlyArray<string>,
  entries: ReadonlyArray<CommandIndexEntry> = [],
  pluginIds: readonly string[] = BUNDLED_PLUGIN_IDS,
): CommandAliasConflictError | CommandAliasTargetError | undefined => {
  const kinds = new Map(entries.map((entry) => [entry.id, entry.sourceKind]));
  const [finding] = aliasRegistrationFindings({
    builtIns: BUILT_IN_COMMAND_FACTS,
    policy,
    tooling: appCommandIds.map((id) => ({ id, sourceKind: kinds.get(id) ?? "tooling" })),
    pluginIds,
  });
  return finding === undefined ? undefined : aliasRegistrationError(finding, escapeDiagnosticText);
};

export const commandAliasPolicyError = (
  cache: AppCommandIndexPayload,
  pluginIds?: readonly string[],
): CommandAliasConflictError | CommandAliasTargetError | undefined =>
  commandAliasRegistrationError(
    cache.aliasPolicy,
    cache.entries.map((entry) => entry.id),
    cache.entries,
    pluginIds,
  );
