import { reservedToolingNameOwner } from "@lando/engine/commands/reserved-tokens";
import { globalConfigIssuesError } from "@lando/engine/config/global-config-errors";
import { configRootFailure } from "@lando/engine/config/roots";
import { rejectedEnvSettingIssue } from "@lando/paths/config-sources";
import { shellArg } from "@lando/paths/shell-quote";
import { type ConfigError, UnknownCommandError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { AliasPolicyFailure } from "./config-cli-globals";

export const UNKNOWN_COMMAND_FALLBACK = "Run `lando help --all` to list commands.";

export interface UnknownCommandGuidance {
  readonly execCommand?: string;
  readonly eligibleServices?: readonly string[];
  readonly remediation?: string;
  readonly suggestions?: ReadonlyArray<string>;
}

/**
 * Remediation for a reserved name no registered built-in answers yet, such as an unknown
 * `scratch:*` command: the name stays Lando's, so no task or plugin answers it either.
 */
export const reservedNameGuidance = (token: string): UnknownCommandGuidance | undefined => {
  const owner = reservedToolingNameOwner(token);
  if (owner === undefined) return undefined;
  const family = ["scratch", "global"].find((name) => token.startsWith(`${name}:`));
  return family !== undefined
    ? {
        remediation: `\`lando ${token}\` is reserved for Lando's ${family} commands (${owner}). Run \`lando help ${family}\` to list them.`,
      }
    : { remediation: `\`lando ${token}\` is reserved for ${owner}, which is not available yet.` };
};

export const unknownCommandError = (
  commandToken: string,
  guidance: UnknownCommandGuidance = {},
): UnknownCommandError => {
  const { eligibleServices } = guidance;
  if (eligibleServices !== undefined) {
    const tool = escapeDiagnosticText(commandToken.replace(/^app:/, ""));
    const exec = guidance.execCommand ?? "exec";
    const choices = eligibleServices.map(
      (service) => `\`lando ${exec} ${shellArg(escapeDiagnosticText(service))} -- ${shellArg(tool)} …\``,
    );
    return new UnknownCommandError({
      message: `Multiple services provide "${tool}", so Lando cannot choose one automatically.`,
      commandToken,
      eligibleServices,
      suggestions: [],
      remediation: [`Choose a service explicitly: ${choices.join(" or ")}.`, guidance.remediation]
        .filter(Boolean)
        .join(" "),
    });
  }
  return new UnknownCommandError({
    message: `Unknown command "${escapeDiagnosticText(commandToken)}".`,
    commandToken,
    suggestions: [...(guidance.suggestions ?? [])],
    remediation: guidance.remediation ?? UNKNOWN_COMMAND_FALLBACK,
  });
};

/**
 * Why a token nothing owns fails when the global `commandAliases` can't be trusted: the alias the
 * user meant never registered, and the `ConfigError` config loading reports says how to fix it.
 */
export const aliasPolicyFailureError = (failure: AliasPolicyFailure): ConfigError => {
  switch (failure._tag) {
    case "unreadable":
      return configRootFailure(failure.error);
    case "refused":
      return globalConfigIssuesError(failure.settings.map(rejectedEnvSettingIssue), failure.file);
    default:
      return failure satisfies never;
  }
};
