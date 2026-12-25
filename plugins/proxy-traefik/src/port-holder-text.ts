import { redactString, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import type { TraefikProxyDependencies } from "./proxy-types.ts";

const MAX_HOLDER_TEXT = 160;

export const diagnosticRedactor = (
  dependencies: Pick<TraefikProxyDependencies, "redactDiagnostic">,
): ((text: string) => string) => {
  if (dependencies.redactDiagnostic !== undefined) return dependencies.redactDiagnostic;
  const fallback = standaloneSecretsRedactor({ ...process.env });
  return (text) => redactString(text, fallback);
};

export const boundedHolderText = (redact: (text: string) => string, value: string): string => {
  const cleaned = redact(value)
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  return cleaned.length <= MAX_HOLDER_TEXT ? cleaned : `${cleaned.slice(0, MAX_HOLDER_TEXT - 1)}…`;
};

export const optionalHolderText = (
  redact: (text: string) => string,
  value: string | undefined,
): string | undefined => {
  if (value === undefined) return undefined;
  const next = boundedHolderText(redact, value);
  return next.length === 0 ? undefined : next;
};
