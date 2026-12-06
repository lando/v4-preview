import { SecretNotFoundError, SecretReferenceInvalidError } from "@lando/sdk/errors";
import { parseSecretReference } from "@lando/sdk/secrets";
import { SecretStore } from "@lando/sdk/services";
import { type Context, Effect, Layer, Result } from "effect";
import { resolveScopedHostEnv } from "./host-execution-context.ts";

/** Default env-var prefix the built-in `SecretStore` reads `${secret:…}` ids from. */
export const DEFAULT_SECRET_ENV_PREFIX = "LANDO_SECRET_";

export interface EnvSecretStoreOptions {
  /** Env-var prefix. A `${secret:ID}` reference resolves `${prefix}${ID}`. */
  readonly prefix?: string;
  /** Environment source. Defaults to `HostEnvironment`, then `HostExecutionDefaults` env, then live `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const bareEnvReference = (secret: string): Result.Result<string, SecretReferenceInvalidError> => {
  const reference = parseSecretReference(secret);
  if (Result.isFailure(reference)) return Result.fail(reference.failure);
  if (reference.success.scheme !== undefined) {
    return Result.fail(
      new SecretReferenceInvalidError({
        message: "The environment secret store only accepts bare secret ids.",
        reference: secret,
        remediation: "Use a bare secret id or route this reference to its scheme's secret store.",
      }),
    );
  }
  return Result.succeed(secret);
};

/**
 * Build the env-backed `SecretStore` implementation. `${secret:ID}` resolves the
 * env var `${prefix}${ID}` (default prefix `LANDO_SECRET_`). A missing secret
 * fails with {@link SecretNotFoundError} carrying the requested id. `list`
 * enumerates only prefixed ids (prefix stripped, sorted) so it never leaks
 * unrelated environment variables or any secret value. `has` uses the same
 * reference parsing as `get` and reports false for ids `get` rejects.
 */
export const makeEnvSecretStore = (
  options: EnvSecretStoreOptions = {},
): Context.Service.Shape<typeof SecretStore> => {
  const prefix =
    options.prefix === "" || options.prefix === undefined ? DEFAULT_SECRET_ENV_PREFIX : options.prefix;
  const currentEnv: Effect.Effect<Readonly<Record<string, string | undefined>>> =
    options.env !== undefined
      ? Effect.succeed(options.env)
      : Effect.map(resolveScopedHostEnv(), (env) => env ?? process.env);

  return SecretStore.of({
    id: "env",
    schemes: [],
    get: (secret) => {
      const reference = bareEnvReference(secret);
      if (Result.isFailure(reference)) return Effect.fail(reference.failure);
      return Effect.flatMap(currentEnv, (env) => {
        const value = env[`${prefix}${secret}`];
        return value === undefined
          ? Effect.fail(
              new SecretNotFoundError({
                message: `Secret '${secret}' was not found in the environment.`,
                secret,
                remediation: `Set the environment variable ${prefix}${secret} to provide it.`,
              }),
            )
          : Effect.succeed(value);
      });
    },
    has: (secret) =>
      Result.isSuccess(bareEnvReference(secret))
        ? Effect.map(currentEnv, (env) => env[`${prefix}${secret}`] !== undefined)
        : Effect.succeed(false),
    list: Effect.map(currentEnv, (env) =>
      Object.keys(env)
        .filter((key) => key.startsWith(prefix) && env[key] !== undefined)
        .map((key) => key.slice(prefix.length))
        .sort(),
    ),
  });
};

/** Build the env-backed `SecretStore` Live Layer. */
export const layerWith = (options: EnvSecretStoreOptions = {}): Layer.Layer<SecretStore> =>
  Layer.succeed(SecretStore, makeEnvSecretStore(options));

/** Default `SecretStore` Live Layer: env-backed, `LANDO_SECRET_` prefix, live `process.env`. */
export const layer: Layer.Layer<SecretStore> = layerWith();
