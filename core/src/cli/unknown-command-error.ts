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
