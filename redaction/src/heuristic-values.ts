/** Values collected from secret-looking keys, minus published defaults and public credential identities. */
import {
  collectPublicCredentialValues,
  isPublicDefaultCredential,
  isSecretEnvName,
  isSecretStructuralName,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";

export const nonEmpty = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0;

const collectHeuristicValues = (
  sourceEnv: Readonly<Record<string, unknown>> | undefined,
  publicValues: ReadonlySet<string> | undefined,
  recognizes: (name: string) => boolean,
): string[] => {
  if (sourceEnv === undefined) return [];
  const localPublicValues = collectPublicCredentialValues(sourceEnv);
  const values: string[] = [];
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (
      recognizes(key) &&
      typeof value === "string" &&
      nonEmpty(value) &&
      !isPublicDefaultCredential(value) &&
      !localPublicValues.has(value) &&
      !publicValues?.has(value) &&
      isUsableExactRedactionValue(value)
    ) {
      values.push(value);
    }
  }
  return values;
};

export const collectSecretEnvValues = (
  sourceEnv: Record<string, string | undefined> | undefined,
  publicValues?: ReadonlySet<string>,
): string[] => {
  const values = collectHeuristicValues(sourceEnv, publicValues, isSecretEnvName);
  if (sourceEnv === undefined) return values;
  // Discover exact values at collection time, not while scanning each output payload.
  for (const raw of Object.values(sourceEnv)) {
    if (!raw?.trimStart().startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (typeof parsed === "object" && parsed !== null) {
      const entries: [string, unknown][] = Object.entries(parsed);
      if (entries.every(([, value]) => typeof value === "string")) {
        values.push(...collectHeuristicValues(Object.fromEntries(entries), publicValues, isSecretEnvName));
      }
    }
  }
  return values;
};

export const collectSecretStructuralValues = (
  fields: Record<string, string | undefined> | undefined,
  publicValues?: ReadonlySet<string>,
): string[] => collectHeuristicValues(fields, publicValues, isSecretStructuralName);
