import { Effect, Schema } from "effect";

/**
 * Raised when a `${secret:…}` reference (or a `SecretStore.get` call) cannot be
 * resolved by the active `SecretStore`. Carries the requested secret id so the
 * renderer can point the user at the missing source.
 */
export class SecretNotFoundError extends Schema.TaggedError<SecretNotFoundError>()("SecretNotFoundError", {
  message: Schema.String,
  secret: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
    Schema.withConstructorDefault(
      Effect.succeed("Create the named secret in the active secret store, then retry."),
    ),
  ),
}) {}

export class SecretStoreUnavailableError extends Schema.TaggedError<SecretStoreUnavailableError>()(
  "SecretStoreUnavailableError",
  {
    message: Schema.String,
    storeId: Schema.String,
    reason: Schema.Literals(["locked", "unauthenticated", "denied", "timeout", "cli-missing"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SecretReferenceInvalidError extends Schema.TaggedError<SecretReferenceInvalidError>()(
  "SecretReferenceInvalidError",
  {
    message: Schema.String,
    reference: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** One entry of `SecretsUnavailableError`: a secret or a store, and the services that need it. */
const SecretFailureEntry = Schema.Struct({
  _tag: Schema.Literals([
    "SecretNotFoundError",
    "SecretStoreUnavailableError",
    "SecretReferenceInvalidError",
  ]),
  message: Schema.String,
  remediation: Schema.NonEmptyString,
  services: Schema.NonEmptyArray(Schema.String),
  /** The secret's id. Output redaction masks a nested field called `secret`. */
  id: Schema.optionalKey(Schema.String),
  reference: Schema.optionalKey(Schema.String),
  storeId: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(SecretStoreUnavailableError.fields.reason),
});
export type SecretFailure = typeof SecretFailureEntry.Type;

/** Raised instead of the single error when an operation needs several secrets it cannot get. */
export class SecretsUnavailableError extends Schema.TaggedError<SecretsUnavailableError>()(
  "SecretsUnavailableError",
  {
    message: Schema.String,
    failures: Schema.NonEmptyArray(SecretFailureEntry),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export type SecretStoreError =
  | SecretNotFoundError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError;
