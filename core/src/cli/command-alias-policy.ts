import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { blockingAliasRegistrationFinding } from "@lando/engine/commands/alias-registration";
import { aliasRegistrationError } from "@lando/engine/commands/alias-registration-error";
import type { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { BUILT_IN_COMMAND_FACTS } from "./built-in-command-facts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";

const BUNDLED_PLUGIN_IDS = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.id);

export interface CommandAliasCheck {
  /** The app's own `commandAliases`; absent outside an app. */
  readonly app?: CommandAliasPolicy | undefined;
  readonly global?: CommandAliasPolicy | undefined;
  readonly entries?: ReadonlyArray<Pick<CommandIndexEntry, "id" | "sourceKind">>;
  readonly pluginIds?: readonly string[];
  /** The token being routed, when there is one. */
  readonly token?: string;
}

/** The first reason an app's commands can't register, as the tagged error a rebuild or route reports. */
export const commandAliasRegistrationError = (
  check: CommandAliasCheck,
): CommandAliasConflictError | CommandAliasTargetError | undefined => {
  const finding = blockingAliasRegistrationFinding({
    builtIns: BUILT_IN_COMMAND_FACTS,
    app: check.app,
    global: check.global,
    tooling: (check.entries ?? []).map((entry) => ({ id: entry.id, sourceKind: entry.sourceKind })),
    pluginIds: check.pluginIds ?? BUNDLED_PLUGIN_IDS,
    ...(check.token === undefined ? {} : { token: check.token }),
  });
  return finding === undefined ? undefined : aliasRegistrationError(finding, escapeDiagnosticText);
};
