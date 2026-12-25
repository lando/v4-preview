import { DATABASE_FAMILY_ENV_KEYS, LANDO_DB_ENV_KEYS } from "../database-creds/families.ts";

/** Published development credentials, not private secret values. */
export const DEFAULT_PASSWORD = "lando";
export const MINIO_DEFAULT_PASSWORD = "landolando";
export const MSSQL_DEFAULT_PASSWORD = "Landolando1";

export const PUBLIC_DEFAULT_CREDENTIALS: readonly string[] = Object.freeze([
  DEFAULT_PASSWORD,
  MINIO_DEFAULT_PASSWORD,
  MSSQL_DEFAULT_PASSWORD,
]);

export const isPublicDefaultCredential = (value: string): boolean =>
  PUBLIC_DEFAULT_CREDENTIALS.includes(value);

type CredentialFields<T> = {
  readonly user?: T | undefined;
  readonly password?: T | undefined;
  readonly database?: T | undefined;
  readonly rootPassword?: T | undefined;
};

// MariaDB publishes MYSQL_* and MARIADB_* side by side; pairing keys by index keeps their identities apart.
const ENV_CREDENTIAL_TUPLES: ReadonlyArray<CredentialFields<string>> = [
  LANDO_DB_ENV_KEYS,
  ...Object.values(DATABASE_FAMILY_ENV_KEYS).flatMap((keys) =>
    Array.from({ length: Math.max(keys.password.length, keys.rootPassword.length) }, (_, index) => ({
      user: keys.user[index],
      password: keys.password[index],
      database: keys.database[index],
      rootPassword: keys.rootPassword[index],
    })),
  ),
];

const read = (environment: Readonly<Record<string, unknown>>, key: string | undefined): unknown =>
  key === undefined ? undefined : environment[key];

/** Git's `GIT_CONFIG_KEY_<n>` holds a setting's name, which can embed a credential (`url.<url>.insteadOf`). */
const GIT_CONFIG_KEY_NAME = /^GIT_CONFIG_KEY_\d+$/u;
export const GIT_SAFE_DIRECTORY = "safe.directory";

/**
 * A password is public only when it equals its own credential's user or database name. The git setting
 * Lando plans for an app mount is public under its own key.
 */
export const collectPublicCredentialValues = (
  environment: Readonly<Record<string, unknown>> | undefined,
  creds?: CredentialFields<unknown>,
): ReadonlySet<string> => {
  const tuples: CredentialFields<unknown>[] = creds === undefined ? [] : [creds];
  if (environment !== undefined) {
    for (const keys of ENV_CREDENTIAL_TUPLES) {
      tuples.push({
        user: read(environment, keys.user),
        password: read(environment, keys.password),
        database: read(environment, keys.database),
        rootPassword: read(environment, keys.rootPassword),
      });
    }
  }
  const values = new Set<string>();
  for (const [key, value] of Object.entries(environment ?? {})) {
    if (value === GIT_SAFE_DIRECTORY && GIT_CONFIG_KEY_NAME.test(key)) values.add(value);
  }
  for (const tuple of tuples) {
    for (const password of [tuple.password, tuple.rootPassword]) {
      if (
        typeof password === "string" &&
        password.trim().length > 0 &&
        (password === tuple.user || password === tuple.database)
      ) {
        values.add(password);
      }
    }
  }
  return values;
};
