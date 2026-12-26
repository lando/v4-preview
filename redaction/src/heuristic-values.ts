/** Values collected from secret-looking keys, minus published defaults and public credential identities. */
import {
  DEFAULT_SECRET_ENV_PREFIX,
  collectPublicCredentialValues,
  isPublicDefaultCredential,
  isSecretEnvName,
  isSecretStructuralName,
  isTokenCountField,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";

export const nonEmpty = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0;

const collectHeuristicValues = (
  source: Readonly<Record<string, unknown>> | undefined,
  publicValues: ReadonlySet<string> | undefined,
  recognizes: (name: string, value: string) => boolean,
): string[] => {
  if (source === undefined) return [];
  const localPublicValues = collectPublicCredentialValues(source);
  const values: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (
      typeof value === "string" &&
      recognizes(key, value) &&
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

type AcceptsEnvValue = (name: string, value: string) => boolean;

const isEnvSecret: AcceptsEnvValue = (name, value) =>
  isSecretEnvName(name) && !isTokenCountField(name, value);

/** `accepts` also judges the entries of a JSON object a variable holds, unless its name declares a secret. */
const collectEnvValues = (
  env: Readonly<Record<string, string | undefined>> | undefined,
  publicValues: ReadonlySet<string> | undefined,
  accepts: AcceptsEnvValue,
): string[] => {
  const values = collectHeuristicValues(env, publicValues, accepts);
  // Discover exact values at collection time, not while scanning each output payload.
  for (const [name, raw] of Object.entries(env ?? {})) {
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
      const within = name.startsWith(DEFAULT_SECRET_ENV_PREFIX) ? isSecretEnvName : accepts;
      if (entries.every(([, value]) => typeof value === "string")) {
        values.push(...collectHeuristicValues(Object.fromEntries(entries), publicValues, within));
      }
    }
  }
  return values;
};

/** For an environment someone declared to Lando: every value under a secret name counts, however short. */
export const collectSecretEnvValues = (
  env: Readonly<Record<string, string | undefined>> | undefined,
  publicValues?: ReadonlySet<string>,
): string[] => collectEnvValues(env, publicValues, isEnvSecret);

const PLAIN_WORD = /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)$/u;

/** For a value only guessed to be a secret: masking a short or common one would rewrite ordinary output. */
export const looksLikeCredential = (value: string): boolean => {
  const text = value.trim();
  if (text.length < 6) return false;
  if (/^[0-9]+$/u.test(text)) return text.length >= 8;
  return text.length >= 16 || !PLAIN_WORD.test(text);
};

const isHostSecret: AcceptsEnvValue = (name, value) =>
  isEnvSecret(name, value) && (name.startsWith(DEFAULT_SECRET_ENV_PREFIX) || looksLikeCredential(value));

/**
 * For the host shell, where a secret-looking name is only a guess: `DB_PASSWORD=root` or `APP_SECRET=true`
 * would mask ordinary words in unrelated output, so the value must look like a credential too.
 */
export const collectHostSecretEnvValues = (
  env: Readonly<Record<string, string | undefined>> | undefined,
): string[] => collectEnvValues(env, undefined, isHostSecret);

export const collectSecretStructuralValues = (
  fields: Record<string, string | undefined> | undefined,
  publicValues?: ReadonlySet<string>,
): string[] =>
  collectHeuristicValues(
    fields,
    publicValues,
    (name, value) => isSecretStructuralName(name) && !isTokenCountField(name, value),
  );
