import { reservedToolingNameOwner } from "@lando/engine/commands/reserved-tokens";
import { UnknownCommandError } from "@lando/sdk/errors";

import { escapeDiagnosticText } from "@lando/sdk/renderer";

export const UNKNOWN_COMMAND_FALLBACK = "Run `lando help --all` to list commands.";

// One edit for short words, two for longer ones; do not guess from a single character or control text.
export const commandTypoBudget = (token: string): number => {
  if (escapeDiagnosticText(token) !== token) return 0;
  const segment = token.slice(token.lastIndexOf(":") + 1);
  return segment.length <= 1 ? 0 : segment.length <= 4 ? 1 : 2;
};

export interface UnknownCommandGuidance {
  readonly remediation?: string;
  readonly suggestions?: ReadonlyArray<string>;
}

/**
 * Remediation for a reserved name no registered built-in answers yet, such as `create` or an unknown
 * `scratch:*` command: the name stays Lando's, so no task or plugin answers it either.
 */
export const reservedNameGuidance = (token: string): UnknownCommandGuidance | undefined => {
  const owner = reservedToolingNameOwner(token);
  if (owner === undefined) return undefined;
  return token.startsWith("scratch:")
    ? {
        remediation: `\`lando ${token}\` is reserved for Lando's scratch commands (${owner}). Run \`lando help scratch\` to list them.`,
      }
    : { remediation: `\`lando ${token}\` is reserved for ${owner}, which is not available yet.` };
};

export const unknownCommandError = (
  commandToken: string,
  guidance: UnknownCommandGuidance = {},
): UnknownCommandError =>
  new UnknownCommandError({
    message: `Unknown command "${escapeDiagnosticText(commandToken)}".`,
    commandToken,
    suggestions: [...(guidance.suggestions ?? [])],
    remediation: guidance.remediation ?? UNKNOWN_COMMAND_FALLBACK,
  });
