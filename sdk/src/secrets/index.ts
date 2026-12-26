/**
 * `@lando/sdk/secrets` — secret redaction primitives.
 *
 * The `SecretStore` service contract and `SecretNotFoundError` live in
 * `@lando/sdk/services` and `@lando/sdk/errors` respectively; this subpath ships
 * the single value-redactor every renderer / logger uses to keep resolved
 * secret values out of user-visible output.
 */

export { credentialTokenKind } from "./credential-tokens.ts";
export { isWholeReference } from "./env-placeholder.ts";
export { inlineMountContentMask } from "./inline-content.ts";
export { type SensitiveInputFieldSpec, collectSensitiveInputTokens } from "./input-redaction.ts";
export {
  type RedactionMatch,
  type TieredRedactionValues,
  isRedactionTokenBoundaryUnit,
} from "./literal-matcher.ts";
export * from "./payload-redactor.ts";
export * from "./public-default-credentials.ts";
export * from "./redactor.ts";
export * from "./redactor-profiles.ts";
export { type ParsedSecretReference, parseSecretReference } from "./reference.ts";
export { isTokenCountField } from "./secret-code.ts";
export type { OpenSecretConstruct } from "./secret-constructs.ts";
export {
  type ContinuationBoundary,
  type ContinuationSuffix,
  type SecretContinuation,
  type SecretContinuationStep,
  continueSecretValue,
  startSecretContinuation,
} from "./secret-continuation.ts";
export {
  DEFAULT_SECRET_ENV_PREFIX,
  isCountInputName,
  isSecretEnvName,
  isSecretFieldName,
  isSecretInputName,
  isSecretStructuralName,
  isSignedQueryName,
  nameSegments,
} from "./secret-names.ts";
export { redactProseField } from "./secret-prose.ts";
export type { RedactedPrefix } from "./secret-readings.ts";
export { findOpenSecretConstruct, maskOpenSecretConstruct } from "./secret-scanner.ts";
export { encodeUriComponent } from "./uri-component.ts";
export {
  type SecretFieldRedaction,
  type ValueRedactionScope,
  isExemptSecretName,
  redactNumber,
  redactSecretField,
  redactValueWith,
  resolveRedactedObjectKey,
} from "./value-redaction.ts";

/** Container transport credentials recovered only for app output redaction. */
export const HOST_PROXY_CREDENTIAL_ENV_NAMES = [
  "LANDO_HOST_PROXY_TOKEN",
  "LANDO_HOST_PROXY_SESSION",
] as const;
