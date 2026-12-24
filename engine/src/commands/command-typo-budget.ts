import { escapeDiagnosticText } from "@lando/sdk/renderer";

// One edit for short words, two for longer ones; do not guess from a single character or control text.
export const commandTypoBudget = (token: string): number => {
  if (escapeDiagnosticText(token) !== token) return 0;
  const segment = token.slice(token.lastIndexOf(":") + 1);
  return segment.length <= 1 ? 0 : segment.length <= 4 ? 1 : 2;
};
